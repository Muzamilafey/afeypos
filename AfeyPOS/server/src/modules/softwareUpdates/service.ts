import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { SoftwareUpdatePreferences, SoftwareUpdateRun, type SoftwareUpdateRunDoc } from '../../models/index.js';
import { env } from '../../config/env.js';

const OWNER = 'Muzamilafey';
const REPOSITORY = 'afeypos';
const REPO_API = `https://api.github.com/repos/${OWNER}/${REPOSITORY}`;
const RELEASES_API = `https://api.github.com/repos/${OWNER}/${REPOSITORY}/releases?per_page=30`;
const API_HEADERS = { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'AfeyPOS-Software-Update-Manager' };

export type UpdateChannel = 'commit' | 'stable' | 'beta';
export interface ReleaseManifest {
  schemaVersion: 1;
  appVersion: string;
  tag: string;
  commitSha: string;
  channel: UpdateChannel;
  packageAsset: string;
  packageSha256: string;
  packageSize: number;
  minimumNode: string;
  migrationStrategy: 'expand-contract';
  migrations: string[];
  components: string[];
  dependencyChanges: string[];
}
export interface ApprovedRelease {
  version: string;
  tag: string;
  commit: string;
  channel: UpdateChannel;
  publishedAt: string;
  notes: string;
  sizeBytes: number;
  manifest: ReleaseManifest;
  packageUrl: string;
}

function appRoot() {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i++, dir = path.dirname(dir)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      if (pkg.name === 'afeypos' && pkg.workspaces) return dir;
    } catch { /* continue walking up */ }
  }
  return path.resolve(process.cwd(), '..');
}

export function updateDataDir() {
  return path.resolve(env().AFEY_UPDATE_DATA_DIR || path.join(appRoot(), '..', 'updates'));
}

export function installedBuild() {
  const root = appRoot();
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  let release: any = null;
  try { release = JSON.parse(fs.readFileSync(path.join(root, '.release.json'), 'utf8')); } catch { /* older installation */ }
  const releaseMatchesPackage = release?.appVersion === pkg.version && validSha(release?.commitSha) && (
    release.channel === 'commit' ? release.tag === `commit-${String(release.commitSha).slice(0, 12)}` : release.tag === `v${pkg.version}`
  );
  const envPath = path.join(root, 'server', '.env');
  let installedAt: string | null = null;
  try { installedAt = fs.statSync(envPath).birthtime.toISOString(); } catch { /* unknown */ }
  return { root, version: String(releaseMatchesPackage ? release.appVersion : pkg.version ?? 'unknown'), commit: releaseMatchesPackage ? release.commitSha : null, tag: releaseMatchesPackage ? release.tag : null, channel: releaseMatchesPackage ? release.channel ?? 'stable' : null, installedAt };
}

const validSha = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{40}$/i.test(v);
const validVersion = (v: unknown): v is string => typeof v === 'string' && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(v);
export const compareVersion = (a: string, b: string) => {
  const parse = (v: string) => {
    const match = /^(\d+)\.(\d+)\.(\d+)(?:-([^+]+))?(?:\+.*)?$/.exec(v);
    if (!match) return null;
    return { nums: match.slice(1, 4).map(Number), pre: match[4]?.split('.') ?? null };
  };
  const x = parse(a), y = parse(b);
  if (!x || !y) return 0;
  for (let i = 0; i < 3; i++) if (x.nums[i] !== y.nums[i]) return x.nums[i] < y.nums[i] ? -1 : 1;
  if (!x.pre && y.pre) return 1;
  if (x.pre && !y.pre) return -1;
  if (!x.pre || !y.pre) return 0;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    if (x.pre[i] === undefined) return -1;
    if (y.pre[i] === undefined) return 1;
    if (x.pre[i] === y.pre[i]) continue;
    const xn = /^\d+$/.test(x.pre[i]), yn = /^\d+$/.test(y.pre[i]);
    if (xn && yn) return Number(x.pre[i]) < Number(y.pre[i]) ? -1 : 1;
    if (xn !== yn) return xn ? -1 : 1;
    return x.pre[i] < y.pre[i] ? -1 : 1;
  }
  return 0;
};

function safeNotes(body: unknown) {
  return typeof body === 'string' ? body.replace(/<[^>]*>/g, '').trim().slice(0, 12000) : '';
}

async function githubJson(url: string, timeoutMs = 12000): Promise<any> {
  const response = await fetch(url, { headers: API_HEADERS, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
  if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}`);
  const length = Number(response.headers.get('content-length') ?? 0);
  if (length > 8_000_000) throw new Error('GitHub returned an unexpectedly large update response');
  const text = await response.text();
  if (Buffer.byteLength(text) > 8_000_000) throw new Error('GitHub returned an unexpectedly large update response');
  return JSON.parse(text);
}

export function parseManifest(raw: any): ReleaseManifest {
  if (!raw || raw.schemaVersion !== 1 || !validVersion(raw.appVersion) || typeof raw.tag !== 'string' ||
      !validSha(raw.commitSha) || !['stable', 'beta'].includes(raw.channel) ||
      typeof raw.packageAsset !== 'string' || !/^afeypos-v[0-9A-Za-z.+-]+\.zip$/.test(raw.packageAsset) ||
      typeof raw.packageSha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(raw.packageSha256) ||
      !Number.isSafeInteger(raw.packageSize) || raw.packageSize < 1 || raw.packageSize > 2_000_000_000 ||
      typeof raw.minimumNode !== 'string' || !/^\d+\.\d+(?:\.\d+)?$/.test(raw.minimumNode) ||
      raw.migrationStrategy !== 'expand-contract' || !Array.isArray(raw.migrations) ||
      !Array.isArray(raw.components) || raw.components.length > 100 || !Array.isArray(raw.dependencyChanges) || raw.dependencyChanges.length > 100 || raw.migrations.length > 100) {
    throw new Error('The release manifest is incomplete or invalid');
  }
  if (raw.migrations.length) throw new Error('This Afey POS version declares database migrations that are not supported by this installer. Update is blocked to protect business data.');
  if (raw.components.some((x: unknown) => typeof x !== 'string' || x.length > 80) || raw.dependencyChanges.some((x: unknown) => typeof x !== 'string' || x.length > 160)) {
    throw new Error('The release manifest contains invalid change metadata');
  }
  return raw as ReleaseManifest;
}

export function safeGitHubAssetUrl(value: unknown, tag: string, name: string): value is string {
  try {
    const u = new URL(String(value));
    return u.protocol === 'https:' && u.hostname === 'github.com' && u.username === '' && u.password === '' && !u.search && !u.hash &&
      u.pathname === `/${OWNER}/${REPOSITORY}/releases/download/${tag}/${name}`;
  } catch { return false; }
}

export async function latestApprovedRelease(channel: UpdateChannel): Promise<ApprovedRelease | null> {
  if (channel === 'commit') return latestMainCommit();
  const releases = await githubJson(RELEASES_API);
  if (!Array.isArray(releases)) throw new Error('GitHub returned an invalid releases list');
  for (const release of releases) {
    const stable = release?.draft === false && release?.prerelease === false;
    const beta = release?.draft === false && release?.prerelease === true;
    if (!(channel === 'stable' ? stable : beta) || release?.immutable !== true || typeof release.tag_name !== 'string') continue;
    const tag = String(release.tag_name);
    if (!/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(tag)) continue;
    const manifestAsset = release.assets?.find((a: any) => a.name === 'afeypos-release.json');
    if (!manifestAsset || Number(manifestAsset.size) < 1 || Number(manifestAsset.size) > 512_000 || !safeGitHubAssetUrl(manifestAsset.browser_download_url, tag, 'afeypos-release.json')) continue;
    const manifestRaw = await githubJson(manifestAsset.browser_download_url, 12000).catch(async (err) => {
      // GitHub's asset URL normally serves JSON directly; its API redirect form is also accepted only on github.com.
      const res = await fetch(manifestAsset.browser_download_url, { headers: { ...API_HEADERS, accept: 'application/octet-stream' }, signal: AbortSignal.timeout(12000), redirect: 'follow' });
      const finalUrl = new URL(res.url);
      if (!res.ok || finalUrl.protocol !== 'https:' || !['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'].includes(finalUrl.hostname)) throw err;
      const text = await res.text();
      if (Buffer.byteLength(text) > 512_000) throw new Error('The release manifest is larger than the approved limit');
      return JSON.parse(text);
    });
    const manifest = parseManifest(manifestRaw);
    if (`v${manifest.appVersion}` !== tag || manifest.tag !== tag || manifest.channel !== channel) continue;
    const commitData = await githubJson(`https://api.github.com/repos/${OWNER}/${REPOSITORY}/commits/${encodeURIComponent(tag)}`);
    if (!validSha(commitData?.sha) || commitData.sha.toLowerCase() !== manifest.commitSha.toLowerCase()) continue;
    const packageAsset = release.assets?.find((a: any) => a.name === manifest.packageAsset);
    if (!packageAsset || !safeGitHubAssetUrl(packageAsset.browser_download_url, tag, manifest.packageAsset) || Number(packageAsset.size) !== manifest.packageSize || (packageAsset.digest && packageAsset.digest.toLowerCase() !== `sha256:${manifest.packageSha256.toLowerCase()}`)) continue;
    const installed = installedBuild();
    if (validVersion(installed.version) && compareVersion(manifest.appVersion, installed.version) <= 0) continue;
    const [nodeMajor, nodeMinor, nodePatch] = process.versions.node.split('.').map(Number);
    const [minMajor, minMinor, minPatch = 0] = manifest.minimumNode.split('.').map(Number);
    if (nodeMajor < minMajor || (nodeMajor === minMajor && nodeMinor < minMinor) || (nodeMajor === minMajor && nodeMinor === minMinor && nodePatch < minPatch)) continue;
    return {
      version: manifest.appVersion, tag, commit: manifest.commitSha, channel,
      publishedAt: String(release.published_at ?? ''), notes: safeNotes(release.body), sizeBytes: manifest.packageSize,
      manifest, packageUrl: packageAsset.browser_download_url,
    };
  }
  return null;
}

async function latestMainCommit(): Promise<ApprovedRelease | null> {
  const current = installedBuild();
  const repository = await githubJson(REPO_API);
  if (typeof repository?.default_branch !== 'string' || !/^[A-Za-z0-9._/-]{1,100}$/.test(repository.default_branch)) throw new Error('GitHub did not return a valid Afey POS default branch');
  const head = await githubJson(`${REPO_API}/commits/${encodeURIComponent(repository.default_branch)}`);
  if (!validSha(head?.sha) || !(head?.commit?.committer?.date ?? head?.commit?.author?.date)) throw new Error('GitHub did not return a valid Afey POS commit');
  const commit = String(head.sha).toLowerCase();
  if (current.commit?.toLowerCase() === commit) return null;

  let filenames: string[] = [];
  if (current.commit) {
    const comparison = await githubJson(`${REPO_API}/compare/${current.commit}...${commit}`);
    if (comparison?.status !== 'ahead' || !Array.isArray(comparison.files) || comparison.files.length >= 300) return null;
    filenames = comparison.files.map((file: any) => String(file?.filename ?? '')).filter(Boolean);
    if (filenames.some((name) => /(^|\/)(migration|migrations)(\/|$)/i.test(name))) return null;
  } else {
    const treeSha = head?.commit?.tree?.sha;
    if (!validSha(treeSha)) throw new Error('GitHub did not return the Afey POS source tree for migration checks');
    const tree = await githubJson(`${REPO_API}/git/trees/${treeSha}?recursive=1`);
    if (tree?.truncated || !Array.isArray(tree?.tree) || tree.tree.some((entry: any) => /(^|\/)(migration|migrations)(\/|$)/i.test(String(entry?.path ?? '')))) return null;
  }

  const packageData = await githubJson(`${REPO_API}/contents/AfeyPOS/package.json?ref=${commit}`);
  if (packageData?.encoding !== 'base64' || typeof packageData.content !== 'string') throw new Error('GitHub did not return the package version for this commit');
  let version: string;
  try { version = String(JSON.parse(Buffer.from(packageData.content.replace(/\s/g, ''), 'base64').toString('utf8')).version); }
  catch { throw new Error('The latest commit has an invalid Afey POS package version'); }
  if (!validVersion(version) || !validVersion(current.version) || compareVersion(version, current.version) < 0) return null;
  const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
  if (nodeMajor < 22 || (nodeMajor === 22 && nodeMinor < 9)) return null;

  const tag = `commit-${commit.slice(0, 12)}`;
  const packageAsset = `afeypos-commit-${commit}.zip`;
  const components = [...new Set(filenames.map((name) => name.split('/')[1]).filter(Boolean))].slice(0, 100);
  const dependencyChanges = filenames.some((name) => /(^|\/)package-lock\.json$/i.test(name)) ? ['workspace dependencies'] : [];
  const manifest: ReleaseManifest = {
    schemaVersion: 1, appVersion: version, tag, commitSha: commit, channel: 'commit', packageAsset,
    packageSha256: '', packageSize: 0, minimumNode: '22.9.0', migrationStrategy: 'expand-contract',
    migrations: [], components, dependencyChanges,
  };
  return {
    version, tag, commit, channel: 'commit', publishedAt: String(head.commit.committer?.date ?? head.commit.author.date),
    notes: safeNotes(head.commit.message), sizeBytes: 0, manifest,
    packageUrl: `https://codeload.github.com/${OWNER}/${REPOSITORY}/zip/${commit}`,
  };
}

export function windowsUpdaterReady() {
  const dir = updateDataDir();
  return process.platform === 'win32' &&
    fs.existsSync(path.join(dir, 'updater-installed.json')) &&
    fs.existsSync(path.join(dir, 'update-runner.ps1'));
}

export async function updateStatus() {
  const prefs = await preferences();
  const current = installedBuild();
  const active = await SoftwareUpdateRun.findOne({ status: { $in: ['scheduled', 'queued', 'running'] } }).sort({ createdAt: -1 }).lean();
  const release = prefs?.latest as ApprovedRelease | null | undefined;
  return {
    installed: current,
    latest: release ?? null,
    updateAvailable: Boolean(release && (release.channel === 'commit' ? release.commit.toLowerCase() !== current.commit?.toLowerCase() : compareVersion(release.version, current.version) > 0)),
    channel: prefs?.channel ?? 'commit', automatic: prefs?.automatic ?? false,
    maintenanceStart: prefs?.maintenanceStart ?? '03:00', scheduledAt: prefs?.scheduledAt ?? null,
    serverTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    remindUntil: prefs?.remindUntil ?? null, lastCheckedAt: prefs?.lastCheckedAt ?? null,
    lastSuccessfulAt: prefs?.lastSuccessfulAt ?? null,
    updaterInstalled: windowsUpdaterReady(),
    installationMode: env().DEPLOYMENT_MODE,
    activeRun: active ? publicRun(active) : null,
  };
}

export function publicRun(run: any) {
  return {
    id: run.runId, previousVersion: run.previousVersion, newVersion: run.newVersion, tag: run.tag,
    initiatorName: run.initiatorName ?? null,
    commit: run.commit, channel: run.channel, status: run.status, stage: run.stage,
    percent: run.percent ?? null, downloadedBytes: run.downloadedBytes ?? null, totalBytes: run.totalBytes ?? null,
    message: run.message ?? '', startedAt: run.startedAt ?? null, completedAt: run.completedAt ?? null,
    backupLocation: run.backupLocation ?? null, migrationStatus: run.migrationStatus,
    rollbackStatus: run.rollbackStatus, error: run.error ?? null, logTail: run.logTail ?? [],
  };
}

export async function checkForUpdate(channel: UpdateChannel) {
  const release = await latestApprovedRelease(channel);
  await SoftwareUpdatePreferences.findOneAndUpdate({}, { $set: { channel, latest: release, lastCheckedAt: new Date(), commitUpdatesDefaulted: true }, $setOnInsert: { scope: 'software-updates', automatic: false, maintenanceStart: '03:00' } }, { upsert: true, new: true });
  return release;
}

/** Use the last daily-approved result for user actions; only the daily job contacts GitHub. */
export async function cachedUpdate(channel: UpdateChannel) {
  const prefs = await preferences();
  if (prefs.channel !== channel || !prefs.lastCheckedAt) return null;
  const release = prefs.latest as ApprovedRelease | null | undefined;
  if (!release || release.channel !== channel || !validVersion(release.version) || !validSha(release.commit) ||
      !release.manifest || release.manifest.channel !== channel || release.manifest.commitSha?.toLowerCase() !== release.commit.toLowerCase()) return null;
  return release;
}

function hmac(payload: Buffer) {
  return crypto.createHmac('sha256', Buffer.from(env().ENCRYPTION_KEY, 'base64')).update(payload).digest('hex');
}

export function safeTimingEqualHex(a: string, b: string) {
  if (!/^[a-f0-9]{64}$/i.test(a) || !/^[a-f0-9]{64}$/i.test(b)) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

function appendSignedProgress(runId: string, value: any) {
  const dir = path.join(updateDataDir(), 'progress');
  fs.mkdirSync(dir, { recursive: true });
  const payload = Buffer.from(JSON.stringify(value), 'utf8');
  const file = path.join(dir, `${runId}.json`);
  const hmacFile = path.join(dir, `${runId}.hmac`);
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, payload, { mode: 0o600 });
  fs.writeFileSync(`${hmacFile}.tmp`, hmac(payload), { mode: 0o600 });
  fs.renameSync(temp, file);
  fs.renameSync(`${hmacFile}.tmp`, hmacFile);
}

export async function initiateUpdate(release: ApprovedRelease, user?: { id?: unknown; name?: string }, scheduled = false) {
  if (!windowsUpdaterReady()) throw new Error('The Windows updater is not installed on this computer. Run the current Afey POS Windows installer as Administrator to enable safe updates.');
  const current = installedBuild();
  if (!validVersion(current.version) || !validVersion(release.version) || compareVersion(release.version, current.version) < 0 || (release.channel === 'commit' ? release.commit.toLowerCase() === current.commit?.toLowerCase() : compareVersion(release.version, current.version) <= 0)) throw new Error('The selected update is not newer than the installed Afey POS commit.');
  const runId = crypto.randomUUID();
  await SoftwareUpdatePreferences.findOneAndUpdate({}, { $setOnInsert: { scope: 'software-updates', channel: 'commit', commitUpdatesDefaulted: true, automatic: false, maintenanceStart: '03:00' } }, { upsert: true });
  const lock = await SoftwareUpdatePreferences.findOneAndUpdate(
    { $or: [{ activeRunId: { $exists: false } }, { activeRunId: null }] },
    { $set: { activeRunId: runId } }, { new: true },
  );
  if (!lock) throw new Error('Another Afey POS update is already queued or running.');
  if (await SoftwareUpdateRun.exists({ status: { $in: ['scheduled', 'queued', 'running'] } })) {
    await SoftwareUpdatePreferences.updateOne({ activeRunId: runId }, { $unset: { activeRunId: 1 } });
    throw new Error('Another Afey POS update is already queued or running.');
  }
  const preparedRelease = release;
  let run: SoftwareUpdateRunDoc;
  try { run = await SoftwareUpdateRun.create({
    runId, previousVersion: current.version, newVersion: preparedRelease.version, tag: preparedRelease.tag,
    commit: preparedRelease.commit, channel: preparedRelease.channel, initiatedBy: user?.id,
    initiatorName: user?.name ?? (scheduled ? 'Automatic update' : 'Administrator'),
    status: scheduled ? 'scheduled' : 'queued', stage: 'preparing', percent: null,
    message: scheduled ? 'Update scheduled and waiting for the maintenance window' : 'Preparing the update service',
    migrationStatus: 'not_started', rollbackStatus: 'not_needed',
  }); } catch (err) {
    await SoftwareUpdatePreferences.updateOne({ activeRunId: runId }, { $unset: { activeRunId: 1 } });
    throw err;
  }
  const payload = {
    schemaVersion: 1, runId, previousVersion: current.version, appRoot: current.root, updateRoot: updateDataDir(),
    release: {
      version: preparedRelease.version, tag: preparedRelease.tag, commit: preparedRelease.commit, channel: preparedRelease.channel,
      publishedAt: preparedRelease.publishedAt, packageUrl: preparedRelease.packageUrl, sizeBytes: preparedRelease.sizeBytes,
      manifest: preparedRelease.manifest,
    },
    automatic: scheduled,
  };
  const bytes = Buffer.from(JSON.stringify(payload), 'utf8');
  const requestDir = path.join(updateDataDir(), 'requests');
  fs.mkdirSync(requestDir, { recursive: true });
  const requestPath = path.join(requestDir, `${runId}.json`);
  try {
    fs.writeFileSync(`${requestPath}.hmac.tmp`, hmac(bytes), { mode: 0o600 });
    fs.renameSync(`${requestPath}.hmac.tmp`, `${requestPath}.hmac`);
    fs.writeFileSync(`${requestPath}.tmp`, bytes, { mode: 0o600 });
    // Publish the request last so the scheduled helper never mistakes a partially written pair for tampering.
    fs.renameSync(`${requestPath}.tmp`, requestPath);
    appendSignedProgress(runId, { runId, status: scheduled ? 'scheduled' : 'queued', stage: 'preparing', percent: null, message: payload.automatic ? 'Waiting for a safe maintenance window' : 'Update queued', at: new Date().toISOString() });
    const child = spawn('schtasks.exe', ['/Run', '/TN', 'AfeyPOS Software Updater'], { detached: true, windowsHide: true, stdio: 'ignore' });
    const failToStart = async (reason: string) => {
      fs.rmSync(requestPath, { force: true }); fs.rmSync(`${requestPath}.hmac`, { force: true });
      appendSignedProgress(runId, { runId, status: 'failed', stage: 'completed', percent: null, message: 'The Windows updater task could not be started', error: reason.slice(0, 300), completedAt: new Date().toISOString(), at: new Date().toISOString() });
      await SoftwareUpdateRun.updateOne({ runId }, { $set: { status: 'failed', stage: 'completed', error: 'Windows update task could not be started', message: 'The updater task could not be started', completedAt: new Date(), logTail: [reason.slice(0, 300)] } });
      await SoftwareUpdatePreferences.updateOne({ activeRunId: runId }, { $unset: { activeRunId: 1, scheduledAt: 1 } });
    };
    child.on('error', (err) => { void failToStart(String(err.message)); });
    child.on('close', (code) => { if (code !== 0) void failToStart(`schtasks exited with code ${code}`); });
    child.unref();
    await SoftwareUpdatePreferences.updateOne({ activeRunId: runId }, { $unset: { scheduledAt: 1 } });
    return run;
  } catch (err) {
    fs.rmSync(requestPath, { force: true }); fs.rmSync(`${requestPath}.hmac`, { force: true });
    await SoftwareUpdateRun.updateOne({ runId }, { $set: { status: 'failed', stage: 'completed', error: 'The update request could not be queued', completedAt: new Date(), message: 'The update request could not be queued' } });
    await SoftwareUpdatePreferences.updateOne({ activeRunId: runId }, { $unset: { activeRunId: 1, scheduledAt: 1 } });
    throw err;
  }
}

export async function syncHelperProgress(runId?: string) {
  const dir = path.join(updateDataDir(), 'progress');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^[-a-f0-9]{36}\.json$/i.test(f) && (!runId || f === `${runId}.json`)) : [];
  let changed = 0;
  for (const name of files) {
    const id = name.slice(0, -5);
    try {
      const file = path.join(dir, name);
      const bytes = fs.readFileSync(file);
      const sig = fs.readFileSync(path.join(dir, `${id}.hmac`), 'utf8').trim();
      if (!safeTimingEqualHex(sig, hmac(bytes))) continue;
      const v = JSON.parse(bytes.toString('utf8'));
      if (v.runId !== id || typeof v.stage !== 'string' || !['preparing', 'compatibility', 'backup', 'download', 'verify', 'dependencies', 'migrations', 'activate', 'restart', 'health', 'completed', 'rollback'].includes(v.stage)) continue;
      const set: Record<string, unknown> = {
        status: ['queued', 'running', 'succeeded', 'failed', 'rolled_back', 'rollback_failed', 'scheduled'].includes(v.status) ? v.status : 'running',
        stage: v.stage, percent: Number.isFinite(v.percent) ? Math.max(0, Math.min(100, v.percent)) : null,
        downloadedBytes: Number.isSafeInteger(v.downloadedBytes) ? v.downloadedBytes : null,
        totalBytes: Number.isSafeInteger(v.totalBytes) ? v.totalBytes : null,
        message: typeof v.message === 'string' ? v.message.slice(0, 300) : '',
        startedAt: v.startedAt ? new Date(v.startedAt) : undefined,
        completedAt: v.completedAt ? new Date(v.completedAt) : undefined,
        backupLocation: typeof v.backupLocation === 'string' ? v.backupLocation.slice(0, 500) : undefined,
        migrationStatus: ['not_started', 'none', 'completed', 'failed'].includes(v.migrationStatus) ? v.migrationStatus : 'not_started',
        rollbackStatus: ['not_needed', 'not_started', 'succeeded', 'failed'].includes(v.rollbackStatus) ? v.rollbackStatus : 'not_needed',
        error: typeof v.error === 'string' ? v.error.replace(/[\r\n].*/s, '').slice(0, 500) : undefined,
        logTail: Array.isArray(v.logTail) ? v.logTail.slice(-30).map((x: unknown) => String(x).replace(/[\r\n].*/s, '').slice(0, 500)) : [],
      };
      const updated = await SoftwareUpdateRun.findOneAndUpdate({ runId: id }, { $set: set }, { new: true });
      if (updated) {
        changed++;
        if (['succeeded', 'failed', 'rolled_back', 'rollback_failed'].includes(updated.status)) {
          const update: any = { $unset: { activeRunId: 1 } };
          if (updated.status === 'succeeded') update.$set = { lastSuccessfulAt: updated.completedAt ?? new Date(), scheduledAt: null };
          await SoftwareUpdatePreferences.updateOne({ activeRunId: id }, update);
        }
      }
    } catch { /* a corrupt helper state is ignored; never use unsigned or malformed progress */ }
  }
  if (!runId) {
    // Avoid leaving a tenant-level update lock stuck if the server died before publishing its request file.
    const queued = await SoftwareUpdateRun.find({ status: { $in: ['queued', 'scheduled'] }, updatedAt: { $lt: new Date(Date.now() - 15 * 60_000) } }).limit(50).lean();
    for (const run of queued) {
      if (fs.existsSync(path.join(updateDataDir(), 'requests', `${run.runId}.json`))) continue;
      await SoftwareUpdateRun.updateOne({ runId: run.runId, status: { $in: ['queued', 'scheduled'] } }, { $set: { status: 'failed', stage: 'completed', message: 'The Windows updater request was not available after restart', error: 'The update request could not be recovered. Check for updates to retry.', completedAt: new Date() } });
      await SoftwareUpdatePreferences.updateOne({ activeRunId: run.runId }, { $unset: { activeRunId: 1, scheduledAt: 1 } });
    }
  }
  return changed;
}

export async function updateRunById(runId: string) {
  await syncHelperProgress(runId);
  const run = await SoftwareUpdateRun.findOne({ runId }).lean();
  return run ? publicRun(run) : null;
}

export async function canSafelyStart() {
  const { Shift, IdempotencyRecord } = await import('../../models/index.js');
  const [openShifts, activeSales] = await Promise.all([
    Shift.countDocuments({ status: 'open' }),
    IdempotencyRecord.countDocuments({ scope: 'sale', status: 'in_progress' }),
  ]);
  return { safe: openShifts === 0 && activeSales === 0, openShifts, activeSales };
}

export async function preferences() {
  let prefs: any = await SoftwareUpdatePreferences.findOne({}).lean();
  if (!prefs) return { channel: 'commit', automatic: false, maintenanceStart: '03:00', scheduledAt: null, remindUntil: null, lastCheckedAt: null, lastSuccessfulAt: null, latest: null };
  if (prefs.commitUpdatesDefaulted !== true) {
    await SoftwareUpdatePreferences.updateOne({ _id: prefs._id }, {
      $set: { channel: 'commit', commitUpdatesDefaulted: true, automatic: false },
      $unset: { latest: 1, lastCheckedAt: 1, scheduledAt: 1 },
    });
    prefs = await SoftwareUpdatePreferences.findById(prefs._id).lean();
  }
  return prefs;
}

export async function savePreferences(patch: { channel?: UpdateChannel; automatic?: boolean; maintenanceStart?: string; scheduledAt?: Date | null; remindUntil?: Date | null }) {
  return SoftwareUpdatePreferences.findOneAndUpdate({}, { $set: patch, $setOnInsert: { scope: 'software-updates' } }, { upsert: true, new: true });
}

export async function updateHistory(limit = 50) {
  await syncHelperProgress();
  return (await SoftwareUpdateRun.find({}).sort({ createdAt: -1 }).limit(limit).lean()).map(publicRun);
}

export async function getRunDoc(runId: string): Promise<SoftwareUpdateRunDoc | null> {
  return SoftwareUpdateRun.findOne({ runId });
}
