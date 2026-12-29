# Third-Party Notices

## agy-powertools

Extensor vendors a subset of the data parsing modules from:

- Project: https://github.com/WhiteBr1ck/agy-powertools
- Source commit: `a178080897e0b6c7142b2c2bbe4d9dd5a726d2d9`
- License: MIT

Vendored files:

- `vendor/agy-core/acp-discovery.mjs`
- `vendor/agy-core/analytics.mjs`
- `vendor/agy-core/atomic-fs.mjs`
- `vendor/agy-core/dashboard.mjs`
- `vendor/agy-core/database.mjs`
- `vendor/agy-core/protobuf.mjs`
- `vendor/agy-core/ssh-account.mjs`

Local changes:

- Usage cache paths were changed from `plugin_data/agy-powertools` to `plugin_data/extensor`.
- The usage scanner shares CLI directory resolution with Extensor and supports standalone agy CLI installations.
- The dashboard can scan only agy CLI without opening desktop data or changing the source of cached records.

The original MIT license is included at `vendor/agy-core/LICENSE`.
