<?php

// Runs the OTP controller from the rate limiting chapter (argument 1) with
// small stand-ins for the Laravel parts. The RateLimiter stand-in suspends
// after every call, so requests running in fibers interleave the way parallel
// PHP-FPM workers do between two cache calls.

namespace Illuminate\Support\Facades {
    class RateLimiter
    {
        public static array $counts = [];

        public static function tooManyAttempts(string $key, int $max): bool
        {
            return self::pause((self::$counts[$key] ?? 0) >= $max);
        }

        public static function hit(string $key, int $decay = 60): int
        {
            return self::pause(self::$counts[$key] = (self::$counts[$key] ?? 0) + 1);
        }

        public static function availableIn(string $key): int
        {
            return 60;
        }

        private static function pause(mixed $result): mixed
        {
            if (\Fiber::getCurrent() !== null) {
                \Fiber::suspend();
            }

            return $result;
        }
    }
}

namespace Illuminate\Http {
    class Request
    {
        public function __construct(private string $phone, private string $address) {}

        public function validate(array $rules): array
        {
            return ['phone' => $this->phone];
        }

        public function ip(): string
        {
            return $this->address;
        }
    }

    class JsonResponse
    {
        public function __construct(public int $status = 200) {}
    }
}

namespace App\Services {
    class OtpSender
    {
        public array $sent = [];

        public function send(string $phone): void
        {
            $this->sent[] = $phone;
        }
    }
}

namespace {
    function response(): object
    {
        return new class
        {
            public function json(array $data, int $status = 200): \Illuminate\Http\JsonResponse
            {
                return new \Illuminate\Http\JsonResponse($status);
            }
        };
    }

    require $argv[1];

    $otp = new \App\Services\OtpSender();
    $request = static fn (string $phone, string $ip): int => (new \App\Http\Controllers\SendOtpController())(new \Illuminate\Http\Request($phone, $ip), $otp)->status;
    $sentTo = static fn (string $phone): int => count(array_keys($otp->sent, $phone, true));

    // Ten requests for one number arrive at the same moment.
    $fibers = [];
    for ($i = 0; $i < 10; $i++) {
        $fibers[] = $fiber = new \Fiber($request);
        $fiber->start('03000000000', "10.0.0.$i");
    }
    do {
        $running = false;
        foreach ($fibers as $fiber) {
            if ($fiber->isSuspended()) {
                $fiber->resume();
                $running = true;
            }
        }
    } while ($running);
    $parallel = $sentTo('03000000000');

    // One address uses up its limit, then asks for somebody else's number.
    for ($i = 0; $i < 10; $i++) {
        $request("0311000000$i", '10.9.9.9');
    }
    $blocked = [$request('03220000000', '10.9.9.9'), $request('03220000000', '10.9.9.9')];
    for ($i = 0; $i < 4; $i++) {
        $request('03220000000', '10.8.8.8');
    }

    echo json_encode(['parallel' => $parallel, 'blocked' => $blocked, 'owner' => $sentTo('03220000000')]);
}
