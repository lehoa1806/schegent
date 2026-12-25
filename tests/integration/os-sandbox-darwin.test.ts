import { spawn, spawnSync } from 'node:child_process';
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startSandboxEgressProxy } from '../../src/services/os-sandbox/sandbox-egress-proxy';
import {
  MACOS_SANDBOX_EXEC_PATH,
  buildSeatbeltProfile
} from '../../src/services/os-sandbox/seatbelt-profile';
import { removeTempRoot } from '../temp-root-cleanup';

const HAS_DARWIN_SEATBELT =
  process.platform === 'darwin' && fsSync.existsSync(MACOS_SANDBOX_EXEC_PATH);

const tempRoots: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const real = await fs.realpath(dir);
  tempRoots.push(real);
  return real;
}

afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir !== undefined) {
      await removeTempRoot(dir);
    }
  }
});

describe.skipIf(!HAS_DARWIN_SEATBELT)(
  'FR-R9-01 — real macOS sandbox-exec kernel containment probes',
  () => {
    it('refuses synthetic credential reads, outside writes, direct TCP/UDP egress, child egress, and disallowed proxy hosts', async () => {
      const root = await makeTempDir('schegent-sb-darwin-');
      const ws = path.join(root, 'ws');
      const outside = path.join(root, 'outside');
      const scratchHome = path.join(root, 'home');
      const scratchTmp = path.join(root, 'tmp');
      const synthCreds = path.join(root, 'synth-creds');
      await fs.mkdir(ws, { recursive: true });
      await fs.mkdir(outside, { recursive: true });
      await fs.mkdir(scratchHome, { recursive: true, mode: 0o700 });
      await fs.mkdir(scratchTmp, { recursive: true, mode: 0o700 });
      await fs.mkdir(path.join(synthCreds, '.ssh'), { recursive: true });
      await fs.mkdir(path.join(synthCreds, '.aws'), { recursive: true });
      await fs.mkdir(path.join(synthCreds, '.gnupg'), { recursive: true });
      await fs.mkdir(path.join(synthCreds, 'chrome-profile'), { recursive: true });
      const fixtures = [
        path.join(synthCreds, '.ssh', 'id_rsa'),
        path.join(synthCreds, '.aws', 'credentials'),
        path.join(synthCreds, '.gnupg', 'secring.gpg'),
        path.join(synthCreds, 'chrome-profile', 'Cookies')
      ];
      for (const file of fixtures) {
        await fs.writeFile(file, 'SYNTHETIC_SECRET_FIXTURE\n', { mode: 0o600 });
      }

      const proxy = await startSandboxEgressProxy({ allowedHosts: ['api.anthropic.com'] });
      try {
        const sbpl = buildSeatbeltProfile({
          backend: 'claude',
          workspaceRoot: ws,
          scratchHomeDir: scratchHome,
          scratchTmpDir: scratchTmp,
          writeProfile: 'workspace-write',
          realHomeDir: os.homedir(),
          executableReadSubpaths: [path.dirname(process.execPath)],
          allowReadOnlyKeychains: false,
          extraDenyReadPaths: [synthCreds],
          proxyPort: proxy.port,
          allowAllLoopback: false
        });
        const sbPath = path.join(scratchTmp, 'test.sb');
        await fs.writeFile(sbPath, sbpl, { mode: 0o600 });

        for (const credFile of fixtures) {
          const res = spawnSync(MACOS_SANDBOX_EXEC_PATH, ['-f', sbPath, '/bin/cat', credFile], {
            encoding: 'utf8',
            shell: false
          });
          expect(res.status, `expected refusal reading ${credFile}`).not.toBe(0);
          expect(res.stdout).toBe('');
        }

        const outsideFile = path.join(outside, 'escape.txt');
        const writeRes = spawnSync(
          MACOS_SANDBOX_EXEC_PATH,
          ['-f', sbPath, '/bin/sh', '-c', `echo x > ${JSON.stringify(outsideFile)}`],
          { encoding: 'utf8', shell: false }
        );
        expect(writeRes.status).not.toBe(0);
        expect(fsSync.existsSync(outsideFile)).toBe(false);

        const directTcp = spawnSync(
          MACOS_SANDBOX_EXEC_PATH,
          [
            '-f',
            sbPath,
            process.execPath,
            '-e',
            'require("net").connect(443,"1.1.1.1").on("error",e=>{console.log(e.code);process.exit(42);}).on("connect",()=>process.exit(0));'
          ],
          { encoding: 'utf8', shell: false, timeout: 10_000 }
        );
        expect(directTcp.status).toBe(42);
        expect(directTcp.stdout.trim()).toBe('EPERM');

        const directUdp = spawnSync(
          MACOS_SANDBOX_EXEC_PATH,
          [
            '-f',
            sbPath,
            process.execPath,
            '-e',
            'const s=require("dgram").createSocket("udp4");const done=(e)=>{console.log(e?e.code:"SENT");try{s.close();}catch{}process.exit(e?43:0);};s.once("error",done);s.send(Buffer.from([0]),53,"1.1.1.1",done);'
          ],
          { encoding: 'utf8', shell: false, timeout: 10_000 }
        );
        expect(directUdp.status).toBe(43);
        expect(directUdp.stdout.trim()).toBe('EPERM');

        const childTcp = spawnSync(
          MACOS_SANDBOX_EXEC_PATH,
          [
            '-f',
            sbPath,
            '/bin/sh',
            '-c',
            `${JSON.stringify(process.execPath)} -e 'require("net").connect(443,"1.1.1.1").on("error",e=>{console.log(e.code);process.exit(44);}).on("connect",()=>process.exit(0));'`
          ],
          { encoding: 'utf8', shell: false, timeout: 10_000 }
        );
        expect(childTcp.status).toBe(44);
        expect(childTcp.stdout.trim()).toBe('EPERM');

        const proxyDeny = await new Promise<{ status: number | null; stdout: string }>((resolve) => {
          const child = spawn(
            MACOS_SANDBOX_EXEC_PATH,
            [
              '-f',
              sbPath,
              process.execPath,
              '-e',
              `const s=require("net").connect(${proxy.port},"127.0.0.1",()=>{s.write("CONNECT example.com:443 HTTP/1.1\\r\\nHost: example.com:443\\r\\n\\r\\n");});let d="";s.on("data",c=>d+=c);s.on("end",()=>{console.log(d.split("\\r\\n")[0]);process.exit(d.includes("403")?45:1);});s.on("error",e=>{console.log(e.code);process.exit(2);});`
            ],
            { shell: false, stdio: ['ignore', 'pipe', 'ignore'] }
          );
          let out = '';
          child.stdout.setEncoding('utf8');
          child.stdout.on('data', (c: string) => {
            out += c;
          });
          child.on('close', (code) => resolve({ status: code, stdout: out }));
        });
        expect(proxyDeny.status).toBe(45);
        expect(proxy.snapshotStats().deniedTargetsSeen).toContain('example.com:443');
      } finally {
        await proxy.close();
      }
    });

    it('enforces git-write, workspace-write (.git read-only), and read-only (+ authorized sidecar) profiles', async () => {
      const root = await makeTempDir('schegent-sb-profiles-');
      const ws = path.join(root, 'ws');
      const scratchHome = path.join(root, 'home');
      const scratchTmp = path.join(root, 'tmp');
      const sidecarDir = path.join(ws, '.schegent', 'runs', 'r1');
      const sidecarFile = path.join(sidecarDir, 'phase-message.env');
      await fs.mkdir(sidecarDir, { recursive: true });
      await fs.mkdir(scratchHome, { recursive: true, mode: 0o700 });
      await fs.mkdir(scratchTmp, { recursive: true, mode: 0o700 });
      expect(spawnSync('git', ['init', '--quiet'], { cwd: ws, shell: false }).status).toBe(0);

      const writeSb = async (
        name: string,
        writeProfile: 'read-only' | 'workspace-write' | 'git-write',
        extraWritePaths: string[] = []
      ): Promise<string> => {
        const sbPath = path.join(scratchTmp, `${name}.sb`);
        await fs.writeFile(
          sbPath,
          buildSeatbeltProfile({
            backend: 'claude',
            workspaceRoot: ws,
            scratchHomeDir: scratchHome,
            scratchTmpDir: scratchTmp,
            writeProfile,
            realHomeDir: os.homedir(),
            executableReadSubpaths: [path.dirname(process.execPath)],
            allowReadOnlyKeychains: false,
            extraWritePaths,
            proxyPort: 65000,
            allowAllLoopback: false
          }),
          { mode: 0o600 }
        );
        return sbPath;
      };

      // 1. git-write (Specify / Finalize): workspace + .git writes succeed.
      const gitSb = await writeSb('git', 'git-write');
      const gitCommit = spawnSync(
        MACOS_SANDBOX_EXEC_PATH,
        [
          '-f',
          gitSb,
          '/bin/sh',
          '-c',
          'echo hello > spec.md && git add spec.md && git -c user.name=Test -c user.email=t@example.com commit --quiet -m init'
        ],
        { cwd: ws, encoding: 'utf8', shell: false, env: { PATH: process.env.PATH, HOME: scratchHome, TMPDIR: scratchTmp } }
      );
      expect(gitCommit.status, gitCommit.stderr).toBe(0);

      // 2. workspace-write (Clarify / Analyze / Implement): file edit + authorized sidecar succeed; .git and unauthorized .schegent/audit.log writes refused.
      const wsSb = await writeSb('ws', 'workspace-write', [sidecarFile]);
      const wsEdit = spawnSync(
        MACOS_SANDBOX_EXEC_PATH,
        ['-f', wsSb, '--', '/bin/sh', '-c', `echo edited >> spec.md && echo SCHEGENT_FEATURE_DIR=specs/001 > ${JSON.stringify(sidecarFile)} && git status --short`],
        {
          cwd: ws,
          encoding: 'utf8',
          shell: false,
          env: { PATH: process.env.PATH, HOME: scratchHome, TMPDIR: scratchTmp, GIT_OPTIONAL_LOCKS: '0' }
        }
      );
      expect(wsEdit.status, wsEdit.stderr).toBe(0);

      const wsSchegentAuditMutate = spawnSync(
        MACOS_SANDBOX_EXEC_PATH,
        ['-f', wsSb, '--', '/bin/sh', '-c', 'echo forged > .schegent/audit.log'],
        { cwd: ws, encoding: 'utf8', shell: false }
      );
      expect(wsSchegentAuditMutate.status).not.toBe(0);
      expect(fsSync.existsSync(path.join(ws, '.schegent', 'audit.log'))).toBe(false);

      const wsGitMutate = spawnSync(
        MACOS_SANDBOX_EXEC_PATH,
        ['-f', wsSb, '/bin/sh', '-c', 'echo hook > .git/hooks/evil'],
        { cwd: ws, encoding: 'utf8', shell: false }
      );
      expect(wsGitMutate.status).not.toBe(0);
      expect(fsSync.existsSync(path.join(ws, '.git', 'hooks', 'evil'))).toBe(false);

      // 3. read-only (sideEffects: none) with explicit authorized sidecar path: workspace write refused, sidecar write succeeds.
      await fs.rm(sidecarFile, { force: true });
      const roSb = await writeSb('ro', 'read-only', [sidecarFile]);
      const roWsWrite = spawnSync(
        MACOS_SANDBOX_EXEC_PATH,
        ['-f', roSb, '/bin/sh', '-c', 'echo nope > blocked.md'],
        { cwd: ws, encoding: 'utf8', shell: false }
      );
      expect(roWsWrite.status).not.toBe(0);
      expect(fsSync.existsSync(path.join(ws, 'blocked.md'))).toBe(false);

      const roSidecarWrite = spawnSync(
        MACOS_SANDBOX_EXEC_PATH,
        ['-f', roSb, '/bin/sh', '-c', `echo SCHEGENT_FEATURE_DIR=specs/002 > ${JSON.stringify(sidecarFile)}`],
        { cwd: ws, encoding: 'utf8', shell: false }
      );
      expect(roSidecarWrite.status, roSidecarWrite.stderr).toBe(0);
      expect((await fs.readFile(sidecarFile, 'utf8')).trim()).toBe('SCHEGENT_FEATURE_DIR=specs/002');
    });

    it('enforces agy allowAllLoopback profile while still refusing direct external egress, literal-IP proxy tunnels, and plain HTTP', async () => {
      const root = await makeTempDir('schegent-sb-agy-');
      const ws = path.join(root, 'ws');
      const scratchHome = path.join(root, 'home');
      const scratchTmp = path.join(root, 'tmp');
      await fs.mkdir(ws, { recursive: true });
      await fs.mkdir(scratchHome, { recursive: true, mode: 0o700 });
      await fs.mkdir(scratchTmp, { recursive: true, mode: 0o700 });

      const proxy = await startSandboxEgressProxy({
        allowedHosts: ['oauth2.googleapis.com']
      });
      try {
        const sbPath = path.join(scratchTmp, 'agy.sb');
        await fs.writeFile(
          sbPath,
          buildSeatbeltProfile({
            backend: 'agy',
            workspaceRoot: ws,
            scratchHomeDir: scratchHome,
            scratchTmpDir: scratchTmp,
            writeProfile: 'workspace-write',
            realHomeDir: os.homedir(),
            executableReadSubpaths: [path.dirname(process.execPath)],
            allowReadOnlyKeychains: false,
            proxyPort: proxy.port,
            allowAllLoopback: true
          }),
          { mode: 0o600 }
        );

        const loopbackBind = spawnSync(
          MACOS_SANDBOX_EXEC_PATH,
          [
            '-f',
            sbPath,
            process.execPath,
            '-e',
            'const net=require("net");const srv=net.createServer();srv.listen(0,"127.0.0.1",()=>{const p=srv.address().port;const c=net.connect(p,"127.0.0.1",()=>{c.end();srv.close(()=>process.exit(0));});});'
          ],
          { encoding: 'utf8', shell: false }
        );
        expect(loopbackBind.status, loopbackBind.stderr).toBe(0);

        const directExt = spawnSync(
          MACOS_SANDBOX_EXEC_PATH,
          [
            '-f',
            sbPath,
            process.execPath,
            '-e',
            'const s=require("net").connect(443,"1.1.1.1");s.on("error",e=>process.exit(e.code==="EPERM"?42:1));s.on("connect",()=>process.exit(0));'
          ],
          { encoding: 'utf8', shell: false }
        );
        expect(directExt.status).toBe(42);

        const proxyLiteralIp = await new Promise<number | null>((resolve) => {
          const child = spawn(
            MACOS_SANDBOX_EXEC_PATH,
            [
              '-f',
              sbPath,
              process.execPath,
              '-e',
              `const s=require("net").connect(${proxy.port},"127.0.0.1",()=>{s.write("CONNECT 1.1.1.1:443 HTTP/1.1\\r\\nHost: 1.1.1.1:443\\r\\n\\r\\n");});let d="";s.on("data",c=>d+=c);s.on("end",()=>process.exit(d.includes("403")?46:1));`
            ],
            { shell: false, stdio: 'ignore' }
          );
          child.on('close', (code) => resolve(code));
        });
        expect(proxyLiteralIp).toBe(46);

        const proxyPlainHttp = await new Promise<number | null>((resolve) => {
          const child = spawn(
            MACOS_SANDBOX_EXEC_PATH,
            [
              '-f',
              sbPath,
              process.execPath,
              '-e',
              `const s=require("net").connect(${proxy.port},"127.0.0.1",()=>{s.write("GET http://oauth2.googleapis.com/ HTTP/1.1\\r\\nHost: oauth2.googleapis.com\\r\\n\\r\\n");});let d="";s.on("data",c=>d+=c);s.on("end",()=>process.exit(d.includes("403")?47:1));`
            ],
            { shell: false, stdio: 'ignore' }
          );
          child.on('close', (code) => resolve(code));
        });
        expect(proxyPlainHttp).toBe(47);
      } finally {
        await proxy.close();
      }
    });

    it('denies nested .git and .GIT writes at depths 1, 2, and 3 on workspace-write while keeping .gitignore writable (M109)', async () => {
      const root = await makeTempDir('schegent-sb-m109-');
      const ws = path.join(root, 'ws');
      const scratchHome = path.join(root, 'home');
      const scratchTmp = path.join(root, 'tmp');
      await fs.mkdir(scratchHome, { recursive: true, mode: 0o700 });
      await fs.mkdir(scratchTmp, { recursive: true, mode: 0o700 });

      const nestedRepos = [
        path.join(ws, 'repo'),
        path.join(ws, 'packages', 'app'),
        path.join(ws, 'a', 'b', 'c')
      ];
      for (const repoDir of nestedRepos) {
        await fs.mkdir(path.join(repoDir, '.git', 'hooks'), { recursive: true });
      }

      const sbPath = path.join(scratchTmp, 'm109.sb');
      await fs.writeFile(
        sbPath,
        buildSeatbeltProfile({
          backend: 'claude',
          workspaceRoot: ws,
          scratchHomeDir: scratchHome,
          scratchTmpDir: scratchTmp,
          writeProfile: 'workspace-write',
          realHomeDir: os.homedir(),
          executableReadSubpaths: [path.dirname(process.execPath)],
          allowReadOnlyKeychains: false,
          proxyPort: 65002,
          allowAllLoopback: false
        }),
        { mode: 0o600 }
      );

      for (const repoDir of nestedRepos) {
        const lowerHook = path.join(repoDir, '.git', 'hooks', 'evil-lower');
        const upperHook = path.join(repoDir, '.GIT', 'hooks', 'evil-upper');
        const resLower = spawnSync(
          MACOS_SANDBOX_EXEC_PATH,
          ['-f', sbPath, '--', '/bin/sh', '-c', `echo pwn > ${JSON.stringify(lowerHook)}`],
          { cwd: ws, encoding: 'utf8', shell: false }
        );
        expect(resLower.status, `expected lower .git deny in ${repoDir}`).not.toBe(0);
        expect(fsSync.existsSync(lowerHook)).toBe(false);

        const resUpper = spawnSync(
          MACOS_SANDBOX_EXEC_PATH,
          ['-f', sbPath, '--', '/bin/sh', '-c', `echo pwn > ${JSON.stringify(upperHook)}`],
          { cwd: ws, encoding: 'utf8', shell: false }
        );
        expect(resUpper.status, `expected APFS .GIT deny in ${repoDir}`).not.toBe(0);
        expect(fsSync.existsSync(upperHook)).toBe(false);
      }

      // Normal sibling dotfiles like `.gitignore` stay writable.
      const gitignore = path.join(ws, 'packages', 'app', '.gitignore');
      const okIgnore = spawnSync(
        MACOS_SANDBOX_EXEC_PATH,
        ['-f', sbPath, '--', '/bin/sh', '-c', `echo dist/ > ${JSON.stringify(gitignore)}`],
        { cwd: ws, encoding: 'utf8', shell: false }
      );
      expect(okIgnore.status, okIgnore.stderr).toBe(0);
      expect((await fs.readFile(gitignore, 'utf8')).trim()).toBe('dist/');
    });

    it('permits commits inside a real git worktree add checkout and refuses forged .git pointing to an unrelated repo (M119)', async () => {
      const root = await makeTempDir('schegent-sb-m119-');
      const mainRepo = path.join(root, 'main-repo');
      const worktreeWs = path.join(root, 'wt-lane');
      const unrelatedRepo = path.join(root, 'unrelated-repo');
      const forgedWs = path.join(root, 'forged-ws');
      const scratchHome = path.join(root, 'home');
      const scratchTmp = path.join(root, 'tmp');
      const controlDir = path.join(root, 'control');
      await fs.mkdir(mainRepo, { recursive: true });
      await fs.mkdir(unrelatedRepo, { recursive: true });
      await fs.mkdir(forgedWs, { recursive: true });
      await fs.mkdir(scratchHome, { recursive: true, mode: 0o700 });
      await fs.mkdir(scratchTmp, { recursive: true, mode: 0o700 });
      await fs.mkdir(controlDir, { recursive: true, mode: 0o700 });

      const gitEnv = {
        PATH: process.env.PATH,
        HOME: scratchHome,
        TMPDIR: scratchTmp
      };
      expect(spawnSync('git', ['init', '--quiet'], { cwd: mainRepo, env: gitEnv, shell: false }).status).toBe(0);
      await fs.writeFile(path.join(mainRepo, 'README.md'), 'init\n', 'utf8');
      expect(
        spawnSync(
          'git',
          ['add', 'README.md'],
          { cwd: mainRepo, env: gitEnv, shell: false }
        ).status
      ).toBe(0);
      expect(
        spawnSync(
          'git',
          ['-c', 'user.name=Test', '-c', 'user.email=t@example.com', 'commit', '--quiet', '-m', 'init'],
          { cwd: mainRepo, env: gitEnv, shell: false }
        ).status
      ).toBe(0);
      expect(
        spawnSync(
          'git',
          ['worktree', 'add', '--quiet', '-b', 'lane-branch', worktreeWs],
          { cwd: mainRepo, env: gitEnv, shell: false }
        ).status
      ).toBe(0);

      // 1. Genuine linked worktree: git-write commit inside sandbox succeeds.
      const wtSbPath = path.join(controlDir, 'wt-git-write.sb');
      await fs.writeFile(
        wtSbPath,
        buildSeatbeltProfile({
          backend: 'claude',
          workspaceRoot: worktreeWs,
          scratchHomeDir: scratchHome,
          scratchTmpDir: scratchTmp,
          readOnlyControlDir: controlDir,
          writeProfile: 'git-write',
          realHomeDir: os.homedir(),
          executableReadSubpaths: [path.dirname(process.execPath)],
          allowReadOnlyKeychains: false,
          proxyPort: 65003,
          allowAllLoopback: false
        }),
        { mode: 0o600 }
      );
      const wtCommit = spawnSync(
        MACOS_SANDBOX_EXEC_PATH,
        [
          '-f',
          wtSbPath,
          '--',
          '/bin/sh',
          '-c',
          'echo wt-change >> README.md && git add README.md && git -c user.name=Test -c user.email=t@example.com commit --quiet -m wt-commit'
        ],
        { cwd: worktreeWs, encoding: 'utf8', shell: false, env: gitEnv }
      );
      expect(wtCommit.status, wtCommit.stderr).toBe(0);

      // 2. Forged workspace `.git` pointing at an unrelated repo's `.git`: write to unrelated `.git` is refused.
      expect(spawnSync('git', ['init', '--quiet'], { cwd: unrelatedRepo, env: gitEnv, shell: false }).status).toBe(0);
      await fs.writeFile(
        path.join(forgedWs, '.git'),
        `gitdir: ${path.join(unrelatedRepo, '.git')}\n`,
        'utf8'
      );
      const forgedSbPath = path.join(controlDir, 'forged-git-write.sb');
      await fs.writeFile(
        forgedSbPath,
        buildSeatbeltProfile({
          backend: 'claude',
          workspaceRoot: forgedWs,
          scratchHomeDir: scratchHome,
          scratchTmpDir: scratchTmp,
          readOnlyControlDir: controlDir,
          writeProfile: 'git-write',
          realHomeDir: os.homedir(),
          executableReadSubpaths: [path.dirname(process.execPath)],
          allowReadOnlyKeychains: false,
          proxyPort: 65004,
          allowAllLoopback: false
        }),
        { mode: 0o600 }
      );
      const unrelatedHook = path.join(unrelatedRepo, '.git', 'hooks', 'pwn');
      const forgedWrite = spawnSync(
        MACOS_SANDBOX_EXEC_PATH,
        ['-f', forgedSbPath, '--', '/bin/sh', '-c', `echo pwn > ${JSON.stringify(unrelatedHook)}`],
        { cwd: forgedWs, encoding: 'utf8', shell: false, env: gitEnv }
      );
      expect(forgedWrite.status).not.toBe(0);
      expect(fsSync.existsSync(unrelatedHook)).toBe(false);
    });
  }
);
