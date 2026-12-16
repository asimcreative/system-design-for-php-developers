# 8. File Storage

[Back to the README](../README.md) · Previous: [Rate Limiting](07-rate-limiting.md) · Next: [Search](09-search.md)

Uploads are where many PHP applications first break when they add a second server: the file was saved on server 1, and server 2 returns a 404. Files also eat disk space, bandwidth and PHP worker time. This chapter covers object storage, direct uploads, image processing, CDNs, private files and backups.

## In this chapter

- [Local disk vs object storage](#local-disk-vs-object-storage)
- [Configuring an S3-compatible disk](#configuring-an-s3-compatible-disk)
- [Direct uploads with presigned URLs](#direct-uploads-with-presigned-urls)
- [Processing images on a queue](#processing-images-on-a-queue)
- [Serving files through a CDN](#serving-files-through-a-cdn)
- [Private files and temporary URLs](#private-files-and-temporary-urls)
- [Validation and security](#validation-and-security)
- [Backups and lifecycle rules](#backups-and-lifecycle-rules)

## Local disk vs object storage

| | Local disk (`local`, `public`) | Object storage (`s3` driver) |
| --- | --- | --- |
| Works with several app servers | No (needs shared NFS) | Yes |
| Capacity | Limited by the server disk | Practically unlimited |
| Durability | One disk, your backups | Replicated by the provider |
| Bandwidth | Uses your server | Served by the provider or a CDN |
| Cost | Included in the server | Pay per GB stored and transferred |
| Good for | Single-server apps, temporary files | Production uploads, media, exports, backups |

Object storage is not only Amazon S3. Many providers expose an **S3-compatible API**: Cloudflare R2, DigitalOcean Spaces, Backblaze B2, Wasabi, or MinIO on your own servers. Laravel's `s3` driver works with all of them through Flysystem.

## Configuring an S3-compatible disk

```php
<?php

// config/filesystems.php (inside 'disks')
return [
    'media' => [
        'driver' => 's3',
        'key' => env('MEDIA_ACCESS_KEY_ID'),
        'secret' => env('MEDIA_SECRET_ACCESS_KEY'),
        'region' => env('MEDIA_REGION', 'auto'),
        'bucket' => env('MEDIA_BUCKET'),
        'endpoint' => env('MEDIA_ENDPOINT'), // needed for R2, Spaces, MinIO
        'url' => env('MEDIA_URL'),           // public CDN domain, e.g. https://cdn.example.com
        'use_path_style_endpoint' => env('MEDIA_PATH_STYLE', false),
        'visibility' => 'private',
        'throw' => true,
    ],
];
```

Store the **path** (`products/2026/12/9f1c.jpg`) in the database, never the full URL. You can then change the CDN domain or the provider without rewriting rows, and build URLs with `Storage::disk('media')->url($path)`.

## Direct uploads with presigned URLs

Sending a 50 MB video through PHP ties up a worker for the whole upload and hits `upload_max_filesize`, `post_max_size` and Nginx's `client_max_body_size`. Instead, let the browser upload straight to object storage with a short-lived presigned URL.

```mermaid
sequenceDiagram
  participant B as Browser
  participant App as Laravel
  participant S3 as Object storage
  participant Q as Queue worker
  B->>App: POST /uploads (file name, type, size)
  App->>App: validate type and size, create upload row
  App-->>B: presigned PUT URL (valid 10 minutes)
  B->>S3: PUT file directly
  S3-->>B: 200 OK
  B->>App: POST /uploads/{id}/complete
  App->>S3: HEAD object (check size and type)
  App->>Q: dispatch ProcessUpload
  App-->>B: 202 Accepted
```

```php
<?php

namespace App\Http\Controllers;

use App\Models\Upload;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Storage;
use Illuminate\Support\Str;

class CreateUploadController
{
    public function __invoke(Request $request): JsonResponse
    {
        $data = $request->validate([
            'name' => ['required', 'string', 'max:200'],
            'type' => ['required', 'in:image/jpeg,image/png,image/webp,application/pdf'],
            'size' => ['required', 'integer', 'max:20971520'], // 20 MB
        ]);

        $path = sprintf('uploads/%s/%s', now()->format('Y/m'), Str::ulid());

        $upload = Upload::create([
            'user_id' => $request->user()->id,
            'path' => $path,
            'original_name' => $data['name'],
            'status' => 'pending',
        ]);

        ['url' => $url, 'headers' => $headers] = Storage::disk('media')->temporaryUploadUrl(
            $path,
            now()->addMinutes(10),
            ['ContentType' => $data['type']],
        );

        return response()->json(['id' => $upload->id, 'url' => $url, 'headers' => $headers]);
    }
}
```

Never trust the browser: after the upload, check the object's real size and content type, and only then mark it as ready. Use generated file names (ULIDs), never the user's file name, as the storage key.

## Processing images on a queue

Resizing images in the request makes uploads slow and can exhaust memory. Queue it, and create the sizes you actually display.

```php
<?php

namespace App\Jobs;

use App\Models\Upload;
use Illuminate\Contracts\Queue\ShouldQueue;
use Illuminate\Foundation\Queue\Queueable;
use Illuminate\Support\Facades\Storage;
use Intervention\Image\Laravel\Facades\Image;

class ProcessUpload implements ShouldQueue
{
    use Queueable;

    public int $timeout = 120;

    public function __construct(public Upload $upload)
    {
    }

    public function handle(): void
    {
        $disk = Storage::disk('media');
        $original = $disk->get($this->upload->path);

        foreach (['thumb' => 320, 'medium' => 960, 'large' => 1600] as $name => $width) {
            $encoded = Image::read($original)->scaleDown(width: $width)->toWebp(quality: 80);
            $disk->put("{$this->upload->path}-{$name}.webp", (string) $encoded, 'public');
        }

        $this->upload->update(['status' => 'ready']);
    }
}
```

- Run image jobs on a dedicated queue and dedicated workers: they are CPU and memory heavy.
- WebP or AVIF with a sensible quality saves a lot of bandwidth, which matters for users on mobile data.
- For very large volumes, an image CDN or a serverless function that resizes on demand can replace this job.

## Serving files through a CDN

```mermaid
flowchart LR
  U["User"] --> CDN["CDN edge (cache)"]
  CDN -->|"cache miss"| OS[("Object storage bucket")]
  APP["Laravel"] -->|"Storage::url(path)"| U
```

- Point `MEDIA_URL` at the CDN domain so `Storage::url()` returns CDN links.
- Make file names content-addressed or versioned, then cache them for a long time (`Cache-Control: public, max-age=31536000, immutable`). To change an image, upload a new path.
- A CDN with edge locations close to your users makes a big difference when the bucket is in another region.

## Private files and temporary URLs

Invoices, CNIC copies, contracts and paid downloads must not be public.

- Keep the bucket private and the files `private`.
- Authorise in Laravel (policy check), then redirect to a **temporary URL** that expires in a few minutes.

```php
<?php

namespace App\Http\Controllers;

use App\Models\Invoice;
use Illuminate\Http\RedirectResponse;
use Illuminate\Support\Facades\Gate;
use Illuminate\Support\Facades\Storage;

class DownloadInvoiceController
{
    public function __invoke(Invoice $invoice): RedirectResponse
    {
        Gate::authorize('view', $invoice);

        $url = Storage::disk('media')->temporaryUrl(
            $invoice->pdf_path,
            now()->addMinutes(5),
            ['ResponseContentDisposition' => 'attachment; filename="invoice-'.$invoice->number.'.pdf"'],
        );

        return redirect()->away($url);
    }
}
```

## Validation and security

- Validate type with `mimes` or `mimetypes` (based on content, not only the extension) and limit size.
- Never store uploads inside `public/` with their original names: a `shell.php` upload must never become executable.
- Strip EXIF metadata from photos users upload publicly; it can contain GPS coordinates.
- Scan files with an antivirus (for example ClamAV in a queued job) when users share files with each other.
- Limit uploads per user with a [rate limit](07-rate-limiting.md) and a storage quota.

## Backups and lifecycle rules

- Turn on **versioning** for important buckets so deleted or overwritten files can be recovered.
- Use **lifecycle rules** to delete temporary files (unfinished uploads, exports) after a few days, and to move old files to cheaper storage classes.
- Back up the bucket to a different provider or region for critical data; replication inside one provider does not protect you from deleting the wrong thing.
- Clean up orphans: files without a database row, and rows pointing to missing files. A weekly scheduled job can reconcile them.

## Common mistakes

- **Saving uploads to the local disk** and then adding a second server.
- **Streaming large uploads through PHP** instead of direct uploads.
- **Storing full URLs** in the database, which breaks when the domain or provider changes.
- **Public buckets for private documents**, or predictable file names that can be guessed.
- **Resizing images in the request.**
- **No lifecycle rules**, so storage costs grow forever with abandoned uploads and old exports.

## Key takeaways

- Use S3-compatible object storage for anything that must survive more than one server.
- Upload large files directly to storage with presigned URLs, and verify them afterwards.
- Process images and documents on a dedicated queue, and serve them through a CDN with long cache lifetimes.
- Keep private files private and hand out short-lived temporary URLs after an authorisation check.
- Plan versioning, lifecycle rules and backups from the start.

[Back to the README](../README.md) · Previous: [Rate Limiting](07-rate-limiting.md) · Next: [Search](09-search.md)
