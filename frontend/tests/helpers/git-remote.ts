import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export const LOCAL_GIT_PAT = 'test-git-token';

export interface LocalGitRemote {
  path: string;
  url: string;
  cleanup(): void;
}

/** True when git is installed and the server allows local file:// remotes. */
export function canUseLocalGitRemote(): boolean {
  if (process.env.GIT_ALLOW_LOCAL_REPOS !== 'true') return false;
  try {
    execFileSync('git', ['--version'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

/** Creates an isolated bare repository for one test. */
export function createLocalGitRemote(): LocalGitRemote {
  const path = mkdtempSync(join(tmpdir(), 'webpass-git-remote-'));
  execFileSync('git', ['init', '--bare', '--initial-branch=master', path], { stdio: 'pipe' });
  execFileSync('git', ['-C', path, 'symbolic-ref', 'HEAD', 'refs/heads/master'], { stdio: 'pipe' });
  return {
    path,
    url: `file://${path}`,
    cleanup: () => rmSync(path, { recursive: true, force: true }),
  };
}

/** Simulates another writer advancing the remote branch. */
export function writeRemoteFiles(
  remotePath: string,
  files: Record<string, Buffer | Uint8Array | number[]>,
  message = 'other writer'
): void {
  const dir = mkdtempSync(join(tmpdir(), 'webpass-git-remote-write-'));
  try {
    execFileSync('git', ['clone', '--quiet', remotePath, dir], { stdio: 'pipe' });
    execFileSync('git', ['-C', dir, 'config', 'user.name', 'Other'], { stdio: 'pipe' });
    execFileSync('git', ['-C', dir, 'config', 'user.email', 'other@example.com'], { stdio: 'pipe' });
    for (const [rel, content] of Object.entries(files)) {
      const target = join(dir, rel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, Buffer.isBuffer(content) ? content : Buffer.from(content));
    }
    execFileSync('git', ['-C', dir, 'add', '-A'], { stdio: 'pipe' });
    execFileSync('git', ['-C', dir, 'commit', '--quiet', '-m', message], { stdio: 'pipe' });
    const branch = execFileSync('git', ['-C', dir, 'symbolic-ref', '--short', 'HEAD'], { stdio: 'pipe' })
      .toString()
      .trim();
    execFileSync('git', ['-C', dir, 'push', '--quiet', 'origin', `HEAD:${branch}`], { stdio: 'pipe' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function deleteRemoteFiles(remotePath: string, paths: string[], message = 'other delete'): void {
  const dir = mkdtempSync(join(tmpdir(), 'webpass-git-remote-delete-'));
  try {
    execFileSync('git', ['clone', '--quiet', remotePath, dir], { stdio: 'pipe' });
    execFileSync('git', ['-C', dir, 'config', 'user.name', 'Other'], { stdio: 'pipe' });
    execFileSync('git', ['-C', dir, 'config', 'user.email', 'other@example.com'], { stdio: 'pipe' });
    for (const rel of paths) {
      execFileSync('git', ['-C', dir, 'rm', '--quiet', rel], { stdio: 'pipe' });
    }
    execFileSync('git', ['-C', dir, 'commit', '--quiet', '-m', message], { stdio: 'pipe' });
    const branch = execFileSync('git', ['-C', dir, 'symbolic-ref', '--short', 'HEAD'], { stdio: 'pipe' })
      .toString()
      .trim();
    execFileSync('git', ['-C', dir, 'push', '--quiet', 'origin', `HEAD:${branch}`], { stdio: 'pipe' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function remoteShow(remotePath: string, path: string): Buffer {
  const spec = path.startsWith('HEAD:') ? path : `HEAD:${path}`;
  return execFileSync('git', ['-C', remotePath, 'show', spec], { stdio: 'pipe' });
}

export function remoteHas(remotePath: string, path: string): boolean {
  const spec = path.startsWith('HEAD:') ? path : `HEAD:${path}`;
  try {
    execFileSync('git', ['-C', remotePath, 'cat-file', '-e', spec], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}
