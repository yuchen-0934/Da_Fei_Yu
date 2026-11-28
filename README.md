# DaFeiYu (大肥鱼 / Aurabot)

**DaFeiYu (Aurabot)** is a local-first AI companion runtime built on **DSH (DeepSeek Harness)** and **OneBot**, featuring a decoupled SQLite **Memory Core**, fail-closed privacy/outbound safety gates, and native **470K / 500K** long-context compaction.

> **Important Scope Note**: This private repository is the **complete sanitized authoritative source backup** (code, tests, launch/check scripts, manifests, and audit reports). Production runtime state, DPAPI credentials, live SQLite databases (`memory-core.db*`), QQ session logs, and spools are intentionally excluded and must be provisioned/restored separately per machine.

---

## Authoritative Baseline (`aurabot-pre-v2-authority-2026-11-28`)

| Component | Path in Repo | Authoritative Commit | Tag / Version |
| :--- | :--- | :--- | :--- |
| **QQ Plugin (`dsh-aurabot-qq`)** | `dsh-aurabot-qq/` | `5f318e1ac06abb2eb0e1b9075beb5966948f314c` | `aurabot-plugin-pre-v2-authority-2026-11-28-r1` / `1.1.28-pre-v2-authority.1` |
| **Memory Core (`memory-core-r3`)** | `memory-core-r3/` | `896bc457627a51b3d8e3e7d2fe5e08b9f962bd42` | `aurabot-core-pre-v2-authority-2026-11-28` / `0.1.0` |

Pre-V2 is the formal development and production baseline. Heybox, Pet, Group Admin, old Purpose, QZone Social, and Tieba Reader are retired; Diary/QZone publishing, SpeakUp/Companion, BehaviorGate/BehaviorContext, Identity Assembly, Memory Core Adapter, QQ access control, and generic user modules remain. Production verdict: `PASS_WITH_BACKLOG`.

---

## Repository Structure

```text
.
├── AGENTS.md                           # Engineering & safety boundaries
├── AURABOT-AUTHORITY-MANIFEST.json     # Authority baseline manifest
├── README.md                           # Project overview & independent recovery guide
├── start-project.cmd                   # Top-level fail-closed Windows launcher
├── config/
│   └── memory-core-prod.example.json   # Sanitized Memory Core config template
├── dsh-aurabot-qq/                     # Complete QQ Plugin source, E2E & unit tests
├── memory-core-r3/                     # Complete Memory Core source & unit/E2E tests
├── Manifests/
│   ├── SOURCE-BACKUP-SNAPSHOT.json     # Per-file SHA256 & source provenance manifest
│   └── authority-2026-11-27/           # Historical authority manifest snapshots
├── Reports/                            # Closeout, capability restore, compaction & UI reports
└── scripts/
    ├── start-project.cmd               # Scripts-dir launcher wrapper
    └── verify-external-runtime.mjs     # External dependency preflight shim
```

---

## Independent Recovery & Verification

After cloning this repository onto any Windows machine with Node.js >= 22.13:

```powershell
git clone https://github.com/yuchen-0934/Da_Fei_Yu.git
cd Da_Fei_Yu

# 1. Verify Memory Core test suite (instantiate synthetic config from sanitized template)
cd memory-core-r3
Copy-Item config\dev.json.example config\default.json
npm test
cd ..

# 2. Verify QQ Plugin test suite
# Note: test-compaction-e2e-dsh.mjs checks DSH packages via $env:DSH_MODULES_DIR (defaults to D:/DSH/...)
cd dsh-aurabot-qq
npm test
cd ..
```

To launch against a local runtime root (`DAFEIYU_ROOT` is mandatory and fail-closed):

```powershell
$env:DAFEIYU_ROOT = "D:\DaFeiYu"
.\start-project.cmd --check-only
```
