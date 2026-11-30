<?php
// MARTA live-data relay. Runs on your web host, so the API key below is never sent
// to visitors' browsers. Caches MARTA's response for 20 seconds so many visitors
// share one API call.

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
