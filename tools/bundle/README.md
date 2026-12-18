# Signed regional bundles

Regional bundles are signed with ECDSA P-256 and verified in the browser with WebCrypto before any rulepack or WASM bytes are cached or executed.

## Provision the trust key

Create one long-lived signing key in a secure offline environment. Keep the private key out of the repository and CI logs:

```sh
openssl ecparam -name prime256v1 -genkey -noout -out kenri-bundle-private.pem
openssl pkey -in kenri-bundle-private.pem -pubout -out kenri-bundle-public.pem
```

Configure the web build with the matching public key:

```sh
NEXT_PUBLIC_KENRI_BUNDLE_PUBLIC_KEY="$(cat kenri-bundle-public.pem)" pnpm --dir apps/web build
```

The public key is a trust anchor. Do not accept a public key supplied by the bundle itself, and do not rotate the key without distributing a new trusted web build.

## Export a region

Build the WASM binary first (the normal web asset build does this), then export the selected rulepack directory:

```sh
KENRI_BUNDLE_PRIVATE_KEY=/secure/path/kenri-bundle-private.pem \
  go run ./tools/bundle export "United Kingdom" ./rulepacks/uk ./apps/web/public/kenri.wasm ./uk.bundle.json
```

The output is a self-contained JSON file containing the WASM bytes and rulepack specifications. Its signed manifest covers the region, creation timestamp, WASM SHA-256 digest, and each rulepack slug, review date, and SHA-256 digest. The private key is read from a file path in `KENRI_BUNDLE_PRIVATE_KEY`; it is never embedded in the output.

## Field-worker workflow

1. Open Kenri while connected and save the app shell/catalog at least once.
2. Load the signed regional `.json` file using **Field-worker offline bundles**.
3. The browser checks the pinned ECDSA signature and every SHA-256 digest before persisting the bundle in the dedicated IndexedDB store.
4. Open cached program details and run checks offline. The WASM engine and regional rulepacks are re-verified from the signed original before use.
5. Use **Export** to save a verified bundle copy to removable media for another authorized device.

Bundle import/export and local eligibility checks do not send telemetry or personal answers. Citizen-vault wipe operations do not delete regional bundles; those have a separate storage lifecycle.
