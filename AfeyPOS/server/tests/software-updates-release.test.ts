import { afterEach, describe, expect, it, vi } from 'vitest';
import { compareVersion, latestApprovedRelease, parseManifest, safeGitHubAssetUrl } from '../src/modules/softwareUpdates/service.js';

const sha = 'a'.repeat(40);
const checksum = 'b'.repeat(64);
const releaseFor = (version: string, channel: 'stable' | 'beta' = 'stable', immutable = true) => {
  const tag = `v${version}`;
  const packageAsset = `afeypos-${tag}.zip`;
  const manifest = {
    schemaVersion: 1, appVersion: version, tag, commitSha: sha, channel,
    packageAsset, packageSha256: checksum, packageSize: 128,
    minimumNode: '22.9.0', migrationStrategy: 'expand-contract', migrations: [],
    components: ['server', 'web'], dependencyChanges: [],
  };
  const base = `https://github.com/Muzamilafey/afeypos/releases/download/${tag}`;
  return {
    release: {
      tag_name: tag, draft: false, prerelease: channel === 'beta', immutable,
      published_at: '2026-12-09T00:00:00Z', body: 'Approved release',
      assets: [
        { name: 'afeypos-release.json', browser_download_url: `${base}/afeypos-release.json`, size: 400, digest: undefined as string | undefined },
        { name: packageAsset, browser_download_url: `${base}/${packageAsset}`, size: manifest.packageSize, digest: undefined as string | undefined },
      ],
    },
    manifest,
    base,
  };
};

function mockGithub(entry: ReturnType<typeof releaseFor> | null) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/releases?')) return Response.json(entry ? [entry.release] : []);
    if (entry && url === `${entry.base}/afeypos-release.json`) return Response.json(entry.manifest);
    if (entry && url.endsWith(`/commits/${entry.release.tag_name}`)) return Response.json({ sha });
    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => vi.unstubAllGlobals());

describe('approved release validation', () => {
  it('uses semantic ordering, including prerelease precedence', () => {
    expect(compareVersion('0.2.0', '0.1.99')).toBe(1);
    expect(compareVersion('0.2.0-rc.10', '0.2.0-rc.2')).toBe(1);
    expect(compareVersion('0.2.0', '0.2.0-rc.10')).toBe(1);
    expect(compareVersion('0.2.0+build.1', '0.2.0+build.2')).toBe(0);
  });

  it('rejects malformed checksums and declared migrations', () => {
    const { manifest } = releaseFor('0.2.0');
    expect(() => parseManifest({ ...manifest, packageSha256: 'invalid' })).toThrow(/manifest/i);
    expect(() => parseManifest({ ...manifest, migrations: ['001-change.js'] })).toThrow(/migrations/i);
  });

  it('accepts only the expected official GitHub asset URL', () => {
    expect(safeGitHubAssetUrl('https://github.com/Muzamilafey/afeypos/releases/download/v0.2.0/afeypos-v0.2.0.zip', 'v0.2.0', 'afeypos-v0.2.0.zip')).toBe(true);
    expect(safeGitHubAssetUrl('https://evil.example/afeypos-v0.2.0.zip', 'v0.2.0', 'afeypos-v0.2.0.zip')).toBe(false);
    expect(safeGitHubAssetUrl('https://github.com/Muzamilafey/afeypos/releases/download/v0.2.0/other.zip', 'v0.2.0', 'afeypos-v0.2.0.zip')).toBe(false);
  });

  it('offers an immutable stable release whose manifest and tag commit agree', async () => {
    const entry = releaseFor('0.2.0');
    const fetchMock = mockGithub(entry);
    const release = await latestApprovedRelease('stable');
    expect(release?.version).toBe('0.2.0');
    expect(release?.commit).toBe(sha);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('does not offer mutable releases, beta releases on the stable channel, or releases with mismatched package metadata', async () => {
    mockGithub(releaseFor('0.2.0', 'stable', false));
    await expect(latestApprovedRelease('stable')).resolves.toBeNull();

    mockGithub(releaseFor('0.2.0-beta.1', 'beta'));
    await expect(latestApprovedRelease('stable')).resolves.toBeNull();

    const mismatch = releaseFor('0.2.0');
    mismatch.release.assets[1].size++;
    mockGithub(mismatch);
    await expect(latestApprovedRelease('stable')).resolves.toBeNull();

    const digestMismatch = releaseFor('0.2.0');
    digestMismatch.release.assets[1].digest = `sha256:${'c'.repeat(64)}`;
    mockGithub(digestMismatch);
    await expect(latestApprovedRelease('stable')).resolves.toBeNull();

    const commitMismatch = releaseFor('0.2.0');
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/releases?')) return Response.json([commitMismatch.release]);
      if (url === `${commitMismatch.base}/afeypos-release.json`) return Response.json(commitMismatch.manifest);
      if (url.endsWith(`/commits/${commitMismatch.release.tag_name}`)) return Response.json({ sha: 'c'.repeat(40) });
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(latestApprovedRelease('stable')).resolves.toBeNull();
  });

  it('returns no update for an already installed version and surfaces GitHub connection failures', async () => {
    mockGithub(releaseFor('0.1.0'));
    await expect(latestApprovedRelease('stable')).resolves.toBeNull();

    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline'); }));
    await expect(latestApprovedRelease('stable')).rejects.toThrow('offline');
  });
});
