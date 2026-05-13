import { createHash } from 'node:crypto';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';

const base = process.env.REGISTRY_BASE || 'http://127.0.0.1:8787';
const image = process.env.IMAGE || 'quay-io-prometheus-busybox';
const tag = process.env.TAG || 'latest';
const platform = {
  os: process.env.OS || 'linux',
  architecture: process.env.ARCH || 'amd64',
};
const out = process.env.OUT || `/tmp/dockeralias-pull-${image.replaceAll('/', '_')}`;

const acceptIndex = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

const acceptManifest = [
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

async function fetchOk(url, init = {}) {
  const res = await fetch(url, init);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`${init.method || 'GET'} ${url} -> ${res.status} ${res.statusText}\n${text.slice(0, 500)}`);
  }
  return res;
}

function sha256(buffer) {
  return 'sha256:' + createHash('sha256').update(buffer).digest('hex');
}

function digestPath(digest) {
  const [alg, hex] = digest.split(':');
  return path.join(out, 'blobs', alg, hex);
}

async function writeBlob(digest, bytes) {
  const actual = sha256(bytes);
  if (actual !== digest) throw new Error(`digest mismatch: expected ${digest}, got ${actual}`);
  const file = digestPath(digest);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, bytes);
  return bytes.length;
}

async function getBytes(url, init) {
  const res = await fetchOk(url, init);
  return Buffer.from(await res.arrayBuffer());
}

async function getJsonBytes(url, init) {
  const bytes = await getBytes(url, init);
  return { bytes, json: JSON.parse(bytes.toString('utf8')) };
}

console.log(`Pulling ${base}/${image}:${tag}`);
console.log(`Platform ${platform.os}/${platform.architecture}`);
console.log(`Output ${out}`);

await rm(out, { recursive: true, force: true });
await mkdir(path.join(out, 'blobs', 'sha256'), { recursive: true });
await writeFile(path.join(out, 'oci-layout'), JSON.stringify({ imageLayoutVersion: '1.0.0' }, null, 2));

const refUrl = `${base}/v2/${image}/manifests/${tag}`;
const first = await getJsonBytes(refUrl, { headers: { accept: acceptIndex } });
const firstDigest = sha256(first.bytes);
console.log(`Top-level mediaType: ${first.json.mediaType || 'unknown'}`);
console.log(`Top-level digest: ${firstDigest}`);

let manifestBytes = first.bytes;
let manifest = first.json;
let manifestDigest = firstDigest;
let manifestMediaType = first.json.mediaType || 'application/vnd.oci.image.manifest.v1+json';

if (Array.isArray(first.json.manifests)) {
  const descriptor = first.json.manifests.find((item) =>
    item.platform?.os === platform.os && item.platform?.architecture === platform.architecture,
  ) || first.json.manifests[0];
  if (!descriptor?.digest) throw new Error('No platform manifest descriptor found');
  console.log(`Selected manifest: ${descriptor.digest} ${descriptor.platform?.os || '?'}/${descriptor.platform?.architecture || '?'}`);
  const selected = await getJsonBytes(`${base}/v2/${image}/manifests/${descriptor.digest}`, { headers: { accept: acceptManifest } });
  manifestBytes = selected.bytes;
  manifest = selected.json;
  manifestDigest = descriptor.digest;
  manifestMediaType = descriptor.mediaType || selected.json.mediaType || manifestMediaType;
  await writeBlob(manifestDigest, manifestBytes);
} else {
  await writeBlob(manifestDigest, manifestBytes);
}

if (!manifest.config?.digest || !Array.isArray(manifest.layers)) {
  throw new Error('Selected manifest is not an image manifest with config and layers');
}

let total = 0;
const descriptors = [manifest.config, ...manifest.layers];
for (let i = 0; i < descriptors.length; i++) {
  const descriptor = descriptors[i];
  const kind = i === 0 ? 'config' : `layer ${i}/${manifest.layers.length}`;
  const url = `${base}/v2/${image}/blobs/${descriptor.digest}`;
  const bytes = await getBytes(url);
  const size = await writeBlob(descriptor.digest, bytes);
  total += size;
  console.log(`${kind}: ${descriptor.digest} ${size} bytes`);
}

const index = {
  schemaVersion: 2,
  manifests: [{
    mediaType: manifestMediaType,
    digest: manifestDigest,
    size: manifestBytes.length,
    platform,
    annotations: {
      'org.opencontainers.image.ref.name': tag,
      'io.dockeralias.source': `${base}/${image}:${tag}`,
    },
  }],
};
await writeFile(path.join(out, 'index.json'), JSON.stringify(index, null, 2));

console.log('Pull completed');
console.log(JSON.stringify({ image, tag, out, manifestDigest, blobs: descriptors.length + 1, downloadedBytes: total }, null, 2));
