# Media Upload File Policy Hypotheses

## Surface

Tenant-scoped media uploads and tenant media configuration.

## Hypotheses

1. A tenant config may accidentally allow a dangerous MIME type such as `text/html` or `image/svg+xml`; server must still reject it before writing to R2.
2. Browser MIME detection can be empty or misleading; filename extension must also block dangerous executable/script-like files.
3. Non-image common files must upload without image decoding or variant generation, while image uploads keep existing resize/cap behavior.

## Selected Test

Cover server rejection for dangerous MIME/extension and service support for safe non-image files.
