<?php

// The smallest stand-ins for the Laravel parts the flash sale code calls, so
// ClaimGate and the claim controller from case-studies/04-flash-sale.md run
// as written. Redis is real: Redis::eval() sends EVAL to a Redis server, so
// the Lua scripts are tested too. The cache is an array.

namespace Illuminate\Support\Facades {
    class Redis
    {
        public static function eval(string $script, int $numberOfKeys, ...$arguments)
        {
            return \TestRedis::command('EVAL', $script, $numberOfKeys, ...$arguments);
        }
    }

    class Cache
    {
        public static array $store = [];

        public static function get(string $key, $default = null)
        {
            return self::$store[$key] ?? $default;
        }

        public static function put(string $key, $value, $ttl = null): bool
        {
            self::$store[$key] = $value;

            return true;
        }

        public static function forget(string $key): bool
        {
            unset(self::$store[$key]);

            return true;
        }

        public static function remember(string $key, $ttl, \Closure $callback)
        {
            return self::$store[$key] ??= $callback();
        }
    }
}

namespace Illuminate\Support {
    class Str
    {
        public static function ulid(): string
        {
            return bin2hex(random_bytes(13));
        }
    }
}

namespace Illuminate\Http {
    class JsonResponse
    {
        public function __construct(public array $data, public int $status)
        {
        }
    }

    class Request
    {
        public function __construct(private object $user)
        {
        }

        public function user(): object
        {
            return $this->user;
        }
    }
}

namespace App\Models {
    class FlashSale
    {
        public static array $rows = [];

        public static function findOrFail(int $id): object
        {
            return new class (self::$rows[$id]) {
                public function __construct(private array $attributes)
                {
                }

                public function only(array $keys): array
                {
                    return array_intersect_key($this->attributes, array_flip($keys));
                }
            };
        }
    }
}

namespace App\Jobs {
    class CreateFlashOrder
    {
        public static array $dispatched = [];

        public static function dispatch(...$arguments): object
        {
            self::$dispatched[] = $arguments;

            return new class {
                public function onQueue(string $queue): static
                {
                    return $this;
                }
            };
        }
    }
}

namespace {
    final class TestTime
    {
        public function __construct(public int $timestamp)
        {
        }

        public function lt(int $timestamp): bool
        {
            return $this->timestamp < $timestamp;
        }

        public function addMinutes(int $minutes): self
        {
            return new self($this->timestamp + 60 * $minutes);
        }

        public function toIso8601String(): string
        {
            return date('c', $this->timestamp);
        }
    }

    function now(): TestTime
    {
        return new TestTime(time());
    }

    function response(): object
    {
        return new class {
            public function json(array $data, int $status = 200): Illuminate\Http\JsonResponse
            {
                return new Illuminate\Http\JsonResponse($data, $status);
            }
        };
    }

    /** A minimal RESP client: enough for EVAL, GET, SET, SELECT and DEL. */
    final class TestRedis
    {
        private static $socket;

        public static function connect(string $host, int $port, int $database): void
        {
            self::$socket = @stream_socket_client("tcp://{$host}:{$port}", $code, $message, 2);
            if (! self::$socket) {
                throw new RuntimeException("Cannot connect to Redis at {$host}:{$port}: {$message}");
            }
            self::command('SELECT', $database);
        }

        public static function command(...$arguments)
        {
            $request = '*' . count($arguments) . "\r\n";
            foreach ($arguments as $argument) {
                $argument = (string) $argument;
                $request .= '$' . strlen($argument) . "\r\n{$argument}\r\n";
            }
            fwrite(self::$socket, $request);

            return self::reply();
        }

        private static function reply()
        {
            $line = fgets(self::$socket);
            $value = substr($line, 1, -2);

            return match ($line[0]) {
                '+' => $value,
                '-' => throw new RuntimeException("Redis: {$value}"),
                ':' => (int) $value,
                '$' => $value === '-1' ? null : substr(stream_get_contents(self::$socket, (int) $value + 2), 0, -2),
                '*' => $value === '-1' ? null : array_map(fn () => self::reply(), array_fill(0, (int) $value, null)),
            };
        }
    }
}
