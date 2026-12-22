<?php

// Runs the flash sale code from the case study against a real Redis:
// php scenario.php <ClaimGate file> <controller file> <host> <port>
// Prints what happened at each step as JSON.

use App\FlashSale\ClaimGate;
use App\Http\Controllers\ClaimFlashSaleController;
use App\Jobs\CreateFlashOrder;
use App\Models\FlashSale;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Cache;

require __DIR__ . '/stubs.php';
require $argv[1];
require $argv[2];

TestRedis::connect($argv[3], (int) $argv[4], 15);

$saleId = 4242;
$keys = ["flash:{$saleId}:stock", "flash:{$saleId}:buyers"];
TestRedis::command('DEL', ...$keys);
TestRedis::command('SET', $keys[0], 1); // one unit left
FlashSale::$rows[$saleId] = ['id' => $saleId, 'starts_at' => time() - 60, 'ends_at' => time() + 3600];

$gate = new ClaimGate();
$controller = new ClaimFlashSaleController();
$claim = function (int $userId) use ($controller, $saleId, $gate): array {
    $response = $controller(new Request((object) ['id' => $userId]), $saleId, $gate);

    return [$response->status, $response->data['message'] ?? 'claimed'];
};
$state = fn () => [
    'stock' => TestRedis::command('GET', $keys[0]),
    'buyers' => TestRedis::command('SMEMBERS', $keys[1]),
    'sold_out' => Cache::get("flash:{$saleId}:sold_out", false),
];

$steps = [];
$steps[] = ['user 1 claims the last unit', $claim(1), $state()];
$steps[] = ['user 1 claims again', $claim(1), $state()];
$steps[] = ['user 2 claims', $claim(2), $state()];
$gate->release($saleId, 1);
$steps[] = ['user 1 does not pay: release', null, $state()];
$gate->release($saleId, 1);
$steps[] = ['the same claim is released twice', null, $state()];
$steps[] = ['user 2 claims the returned unit', $claim(2), $state()];
$steps[] = ['user 3 claims', $claim(3), $state()];

TestRedis::command('DEL', ...$keys);

echo json_encode(['steps' => $steps, 'orders' => count(CreateFlashOrder::$dispatched)], JSON_PRETTY_PRINT), "\n";
