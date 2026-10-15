# Cloudflare Agent Setup — BZ Flip workspace

Record of the Cloudflare setup performed on **2026-10-11**, installed at the request of
`https://developers.cloudflare.com/agent-setup/prompt.md`. That page's commands assume Node.js and a
supported agent (Claude Code, Codex, Pi, OpenCode, Devin, Cursor/Copilot, Vibe). **Neither holds in this
environment**, so the outcome below diverges from the published script — deliberately.

---

## What is installed

**17 Cloudflare skills**, project scope, in `.agents/skills/`:

| Skill | Skill | Skill |
|---|---|---|
| `cloudflare` | `wrangler` | `workers-best-practices` |
| `workers-profiling` | `durable-objects` | `agents-sdk` |
| `web-perf` | `turnstile-spin` | `cloudflare-email-service` |
| `cloudflare-one` | `cloudflare-one-migrations` | `basin` |
| `k2` | `sandbox-next` | `sandbox-stable` |
| `sandbox-migrate-to-next` | `nextjs-on-cloudflare` | |

260 files total, byte-identical to the upstream repo (per-skill file counts verified after copy).
DSH discovers them by scanning `.agents/skills/*/SKILL.md`; no registration step was needed, and the
session skill catalog updated live. **`.agents/skills.json` was left untouched** — its only entry
points at `.agents/skills/caveman/skills`, and DSH's asar contains no reference to that file, so it is
not the discovery mechanism for these skills.

**Source:** `cloudflare/skills` at commit `c430dd965cea3a8faf0ef035e3b3d73b38518081` (branch `main`,
retrieved 2026-10-11). License: repo `LICENSE` (Apache-2.0 as published upstream).

## What is NOT installed, and why

**1. Cloudflare MCP server (`https://mcp.cloudflare.com/mcp`) — skipped by decision.**
DSH's MCP client (`@deepseek-ai/dsh-mcp-client`) config schema accepts only `transport`
(`stdio` | `streamable-http`), `serverName`, `url`, and static `headers`. Its bundle contains **no OAuth
implementation**, and the Cloudflare remote MCP server authenticates with OAuth. An active entry would
therefore fail its initial connection every session and log an error while contributing no tools. The
entry was left out rather than added broken.

**2. Cloudflare CLI (`cf`) — blocked.**
`npm install -g cf` needs npm; this machine has **no Node.js, npm, or npx** on `PATH`. The only Node
binary present is DSH's bundled runtime (`~/.dsh/dsh-runtimes/.../node/bin/node.exe`, v24.21.0), which
ships no npm. Installing a system Node.js is a larger change than this setup requested and was not done.

## Environment constraints discovered

- `git` over HTTPS fails outright: `schannel: AcquireCredentialsHandle failed: SEC_E_NO_CREDENTIALS`.
  `GIT_SSL_BACKEND=openssl` does not help. **Do not plan around `git clone` here.**
- Python's TLS works, and the bundled interpreter is at
  `C:\Users\jafskf\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe`.
- `tarfile.extractall` fails under the DSH sandbox (extraction tries `os.mkdir` with mode `0o700` and
  trips the file sandbox). Reading members in memory and writing each file with plain `open(..., "wb")`
  works fine.
- Writes are confined to the session workspace (`C:\Users\jafskf\bz flip`); `~/.dsh` is not writable
  without an approval prompt.

## Known leftover: two empty staging directories

`cf-tmp\` and `.cf-tmp\` remain at the workspace root. They are **empty** — every file was deleted — and
retain only one empty subdirectory chain each (`skills-main\skills\agents-sdk` and `skills-main`).

They cannot be removed from a confined shell: DSH's own expected security entry, `Everyone:
DeleteSubdirectoriesAndFiles` (deny) on the workspace root, blocks removing a directory that still holds
a subdirectory. This is a platform deny, **not** a file-permission fault — the bundled
`diagnose-windows-sandbox-acl` script inspected the full ancestor chain and returned
`VERDICT=NOT_THIS_CLASS` with `FIXED=0` and an empty change list, because the signed-in user already
owns these paths and holds `WRITE_DAC`/`WRITE_OWNER` on them. No ACL was changed. Deleting the two
directories needs a session with **full access**; leaving them in place is harmless.

## How to update these skills

There is no supported CLI path here, so re-run the fetch with the bundled Python interpreter. This
rewrites the staging copy; copy the skill directories into `.agents/skills/` afterward:

```powershell
$py = "$env:USERPROFILE\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe"
& $py -c @"
import io, os, tarfile, urllib.request
DEST = r'C:\Users\jafskf\bz flip\.agents\skills'
data = urllib.request.urlopen('https://codeload.github.com/cloudflare/skills/tar.gz/refs/heads/main', timeout=120).read()
tf = tarfile.open(fileobj=io.BytesIO(data), mode='r:gz')
n = 0
for m in tf.getmembers():
    if not m.isfile() or not m.name.startswith('skills-main/skills/'):
        continue
    target = os.path.join(DEST, m.name[len('skills-main/skills/'):].replace('/', os.sep))
    os.makedirs(os.path.dirname(target), exist_ok=True)
    with tf.extractfile(m) as src, open(target, 'wb') as out:
        out.write(src.read())
    n += 1
print('files written:', n)
"@
```

To install a *different* Cloudflare skill set, delete the corresponding directories under
`.agents/skills/` first — the loop above overwrites but never prunes removed upstream files.

## Enabling the MCP server later

If OAuth becomes available (a DSH MCP client release with OAuth support, or a Cloudflare MCP endpoint
accepting a static token), add an entry to the DSH profile patch
(`~/.dsh/profiles/desktop/cordis.patch.yml`) — not `cordis.yml`, which is generated:

```yaml
- insert:
    - id: cloudflare-mcp
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: cloudflare
        transport: streamable-http
        url: https://mcp.cloudflare.com/mcp
        failOnStartupError: false
```

Tools then appear as `mcp__cloudflare__<tool>`. Keep `failOnStartupError: false` while the connection is
unproven, and verify a real tool call before claiming the server works.

## Relevance to this project

The BZ Flip dashboard's stated next step is preparing the app for online hosting. Hosting is a Flask +
SQLite app, so the directly applicable skills are `wrangler` (deployment mechanics),
`workers-best-practices`, and `cloudflare` for product selection — note that Workers runs JavaScript,
so a Python/Flask app cannot be deployed to Workers unchanged. Any hosting recommendation must account
for that runtime mismatch rather than assuming a direct port.
