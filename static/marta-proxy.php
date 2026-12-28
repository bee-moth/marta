<?php
// MARTA live-data relay. Runs on your web host, so the API key below is never sent
// to visitors' browsers. Caches MARTA's response for 20 seconds so many visitors
// share one API call. With ?feed=vehicles it instead reports which trains are new
// CQ400 railcars (see send_new_trains below).

$MARTA_API_KEY = 'PASTE-YOUR-KEY-HERE';
$CACHE_SECONDS = 20;

$FEED_URL = 'https://developerservices.itsmarta.com/mcsmrail/itsmarta/railrealtimearrivals/developerservices/traindata';
$cacheFile = rtrim(sys_get_temp_dir(), '/\\') . '/marta-feed-' . md5(__FILE__) . '.json';

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');

function fail($status, $message) {
    http_response_code($status);
    echo json_encode(['error' => $message]);
    exit;
}

// ?feed=vehicles: which trains are new CQ400s, from MARTA's own trip-planner data
// (the source of the "New MARTA Train" icon in MARTA's app). Needs no API key.
if (($_GET['feed'] ?? '') === 'vehicles') {
    send_new_trains();
    exit;
}

function send_new_trains() {
    $cacheFile = rtrim(sys_get_temp_dir(), '/\\') . '/marta-vehicles-' . md5(__FILE__) . '.json';
    if (is_readable($cacheFile) && time() - filemtime($cacheFile) < 30) { readfile($cacheFile); return; }

    $query = '{ allSpecialVehicle { vehicleRegex vehicleMode name badgeColor } vehiclePositions { vehicleId eventTime consist } }';
    $body = http_post_json('https://itsmarta.com/ride/graphql', json_encode(['query' => $query]));
    $data = $body === false ? null : json_decode($body, true);
    if (!isset($data['data']['vehiclePositions'])) {
        // Unavailable: reuse a recent answer, otherwise report no new trains
        if (is_readable($cacheFile) && time() - filemtime($cacheFile) < 600) { readfile($cacheFile); return; }
        echo json_encode(['trains' => [], 'error' => 'MARTA vehicle data unavailable']);
        return;
    }

    // MARTA's definitions of special trains, e.g. "New MARTA Train" = cars 1001-1224
    $kinds = [];
    foreach ($data['data']['allSpecialVehicle'] ?? [] as $s) {
        if (strtolower($s['vehicleMode'] ?? '') !== 'subway' || empty($s['vehicleRegex'])) continue;
        $re = '~' . str_replace('~', '\~', $s['vehicleRegex']) . '~';
        if (@preg_match($re, '') === false) continue;
        $color = preg_match('/^#[0-9a-f]{3,8}$/i', $s['badgeColor'] ?? '') ? $s['badgeColor'] : '#C6488C';
        $kinds[] = ['re' => $re, 'name' => $s['name'] ?? 'New train', 'color' => $color];
    }

    // The same cars can appear under old train numbers, listed in either order and either in
    // full (1009-1012) or by end cars only (1009, 1012): keep only the latest recent report.
    $reports = [];
    foreach ($data['data']['vehiclePositions'] as $v) {
        $cars = array_values(array_filter(array_map('strval', $v['consist'] ?? []), 'strlen'));
        $id = (string) ($v['vehicleId'] ?? '');
        $t = strtotime($v['eventTime'] ?? '');
        if (!$cars || !preg_match('/^\d{3}$/', $id) || !$t || time() - $t > 900) continue;
        $reports[] = ['id' => $id, 'cars' => $cars, 't' => $t];
    }
    usort($reports, function ($a, $b) { return $b['t'] <=> $a['t']; });
    $latest = [];
    $used = [];
    foreach ($reports as $r) {
        if (!array_intersect($r['cars'], $used)) $latest[] = $r;
        $used = array_merge($used, $r['cars']);
    }

    $trains = [];
    foreach ($latest as $x) {
        foreach ($kinds as $kind) {
            $hit = false;
            foreach ($x['cars'] as $c) if (preg_match($kind['re'], $c)) { $hit = true; break; }
            if ($hit) {
                $trains[] = ['trainId' => $x['id'], 'cars' => $x['cars'], 'carsLabel' => cars_label($x['cars']), 'name' => $kind['name'], 'color' => $kind['color'], 'seenAt' => gmdate('c', $x['t'])];
                break;
            }
        }
    }
    $out = json_encode(['updatedAt' => gmdate('c'), 'trains' => $trains]);
    @file_put_contents($cacheFile, $out, LOCK_EX);
    echo $out;
}

// CQ400s run as fixed sets of four cars numbered in sequence: show "1009–1012"
function cars_label($cars) {
    $n = array_map('intval', $cars);
    sort($n);
    $span = end($n) - $n[0];
    if ($span === 3 && (count($n) === 4 || count($n) === 2)) return $n[0] . "\u{2013}" . end($n);
    return implode(', ', $cars);
}

function http_post_json($url, $payload) {
    if (function_exists('curl_init')) {
        $ch = curl_init($url);
        curl_setopt_array($ch, [
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_TIMEOUT => 15,
            CURLOPT_POST => true,
            CURLOPT_POSTFIELDS => $payload,
            CURLOPT_HTTPHEADER => ['Content-Type: application/json', 'Accept: application/json'],
        ]);
        $body = curl_exec($ch);
        $status = (int) curl_getinfo($ch, CURLINFO_HTTP_CODE);
        curl_close($ch);
        return $status === 200 ? $body : false;
    }
    $ctx = stream_context_create(['http' => [
        'method' => 'POST', 'timeout' => 15, 'ignore_errors' => true,
        'header' => "Content-Type: application/json\r\nAccept: application/json\r\n",
        'content' => $payload,
    ]]);
    $body = @file_get_contents($url, false, $ctx);
    return (isset($http_response_header[0]) && strpos($http_response_header[0], ' 200') !== false) ? $body : false;
}

// Serve from cache when fresh
if (is_readable($cacheFile) && time() - filemtime($cacheFile) < $CACHE_SECONDS) {
    readfile($cacheFile);
    exit;
}

$url = $FEED_URL . '?apiKey=' . urlencode($MARTA_API_KEY);
$body = false;
$status = 0;

if (function_exists('curl_init')) {
    $ch = curl_init($url);
    curl_setopt_array($ch, [
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_TIMEOUT => 15,
        CURLOPT_FOLLOWLOCATION => true,
    ]);
    $body = curl_exec($ch);
    $status = (int) curl_getinfo($ch, CURLINFO_HTTP_CODE);
    curl_close($ch);
} else {
    $ctx = stream_context_create(['http' => ['timeout' => 15, 'ignore_errors' => true]]);
    $body = @file_get_contents($url, false, $ctx);
    if (isset($http_response_header[0]) && preg_match('/\s(\d{3})\s/', $http_response_header[0], $m)) {
        $status = (int) $m[1];
    }
}

if ($body === false || $status === 0) {
    // MARTA unreachable: serve stale cache if we have any
    if (is_readable($cacheFile)) { readfile($cacheFile); exit; }
    fail(502, 'could not reach MARTA');
}
if ($status === 400 || $status === 401 || $status === 403) fail(502, 'MARTA rejected the API key');
if ($status !== 200) fail(502, "MARTA responded $status");

$data = json_decode($body, true);
if (!is_array($data)) fail(502, 'unexpected response from MARTA');

@file_put_contents($cacheFile, $body, LOCK_EX);
echo $body;
