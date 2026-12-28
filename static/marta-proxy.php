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
        echo json_encode(['trains' => [], 'sets' => update_set_log([]), 'error' => 'MARTA vehicle data unavailable']);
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
    $sightings = [];
    foreach ($data['data']['vehiclePositions'] as $v) {
        $cars = array_values(array_filter(array_map('strval', $v['consist'] ?? []), 'strlen'));
        $id = (string) ($v['vehicleId'] ?? '');
        $t = strtotime($v['eventTime'] ?? '');
        if (!$cars || !preg_match('/^\d{3}$/', $id) || !$t) continue;
        // Older reports still count as sightings for the "sets spotted so far" list
        foreach ($cars as $c) {
            foreach ($kinds as $kind) {
                if (preg_match($kind['re'], $c)) { $sightings[] = ['car' => (int) $c, 't' => $t, 'train' => $id]; break; }
            }
        }
        if (time() - $t > 900) continue;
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
    $out = json_encode(['updatedAt' => gmdate('c'), 'trains' => $trains, 'sets' => update_set_log($sightings)]);
    @file_put_contents($cacheFile, $out, LOCK_EX);
    echo $out;
}

// Remembers every CQ400 set seen since launch (first and last time, last train number) in
// cq400-log.json next to this file, starting from the sightings in cq400-seed.json.
// Sets are keyed by their first car: 1009 means cars 1009-1012.
function update_set_log($sightings) {
    $launch = strtotime('2026-12-15T05:00:00Z'); // earlier reports were test runs
    $file = __DIR__ . '/cq400-log.json';
    if (!(is_file($file) ? is_writable($file) : is_writable(__DIR__))) {
        $file = rtrim(sys_get_temp_dir(), '/\\') . '/cq400-log-' . md5(__FILE__) . '.json';
    }
    $fh = @fopen($file, 'c+');
    if ($fh) flock($fh, LOCK_EX);
    $before = $fh ? (string) stream_get_contents($fh) : '';
    $log = json_decode($before, true);
    if (!is_array($log)) $log = [];

    $add = function ($key, $first, $last, $train) use (&$log) {
        if (!isset($log[$key])) { $log[$key] = ['first' => gmdate('Y-m-d\TH:i:s\Z', $first), 'last' => gmdate('Y-m-d\TH:i:s\Z', $last), 'train' => $train]; return; }
        if ($first < strtotime($log[$key]['first'])) $log[$key]['first'] = gmdate('Y-m-d\TH:i:s\Z', $first);
        if ($last > strtotime($log[$key]['last'])) { $log[$key]['last'] = gmdate('Y-m-d\TH:i:s\Z', $last); $log[$key]['train'] = $train; }
    };
    $seed = json_decode((string) @file_get_contents(__DIR__ . '/cq400-seed.json'), true);
    foreach (is_array($seed) ? $seed : [] as $k => $s) $add((string) $k, strtotime($s['first']), strtotime($s['last']), $s['train']);
    foreach ($sightings as $s) {
        if ($s['t'] < $launch || $s['t'] > time() + 300 || $s['car'] < 1001) continue;
        $add((string) ($s['car'] - ($s['car'] - 1001) % 4), $s['t'], $s['t'], $s['train']);
    }
    ksort($log);

    $after = json_encode($log, JSON_FORCE_OBJECT);
    if ($fh) {
        if ($after !== $before) { rewind($fh); ftruncate($fh, 0); fwrite($fh, $after); }
        flock($fh, LOCK_UN);
        fclose($fh);
    }
    $out = [];
    foreach ($log as $k => $s) $out[] = ['cars' => $k . "\u{2013}" . ($k + 3)] + $s;
    return $out;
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
