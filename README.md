# Mobile Game Agent Factory (Unity-first)

Hệ thống sản xuất game mobile theo mô hình **Deterministic Control Plane (0 LLM token điều phối)** kết hợp **Stateless Workers** và các chốt phê duyệt bắt buộc bởi con người.

- **Unity-first (`ADR-02`, `ADR-08`):** Không sửa trực tiếp YAML `.unity` / `.prefab` / `.meta`; thao tác qua Unity Editor API / C# Builder.
- **Không tự động hóa QA gameplay (`ADR-04`):** Chỉ chạy static check & biên dịch Unity; toàn bộ QA gameplay thực hiện thủ công trên Unity Editor / thiết bị Android thật.
- **Tách bạch cổng phê duyệt (`ADR-11`):** Spec Approval → Source Baseline → Human Review → Verified Release Approval → Signing → Separate Publish Approval (không tự động upload lên store).

---

## 1. Yêu cầu môi trường

Chạy trực tiếp trên **Windows PowerShell** (không trộn WSL với `node_modules` Windows):

- **Node.js** `>= 22.0.0` + **Corepack / pnpm** (`pnpm@12.21.0`)
- **Git for Windows**
- **PostgreSQL** (`>= 16`, dùng riêng 3 role `migrator` / `runtime` / `readonly` ở staging/production)
- **Unity Editor** + **Android SDK / NDK / JDK / ADB** *(khi chạy compile/build Unity & Android)*
- **API keys / MCP bridge** *(khi chạy LLM worker: Spec Generator, Codex SDK, Antigravity MCP)*

---

## 2. Cài đặt & Khởi tạo nhanh

```powershell
# 1. Cài dependencies và build toàn bộ workspace
corepack pnpm install
corepack pnpm run build

# 2. Tạo file cấu hình từ mẫu (KHÔNG commit secret)
Copy-Item factory.config.example.yaml factory.config.yaml
Copy-Item .env.example .env

# 3. Khai báo biến môi trường PostgreSQL (ví dụ tối thiểu cho local)
$env:FACTORY_DATABASE_URL = "postgresql://<user>:<pass>@127.0.0.1:5432/game_factory"
# Production/Staging: thiết lập thêm FACTORY_DATABASE_MIGRATION_URL, FACTORY_DATABASE_READONLY_URL
# và đặt database.requireLeastPrivilegeRole: true (xem docs/postgres-role-hardening.md)

# 4. Chạy migration schema (0001–0009) và kiểm tra môi trường
corepack pnpm run factory -- db migrate --config .\factory.config.yaml
corepack pnpm run factory -- doctor --config .\factory.config.yaml --unity-project D:\MyUnityGame
```

> Kiểm tra typecheck & bộ test Control Plane (0 LLM, 0 DB thật):
> ```powershell
> corepack pnpm run typecheck
> corepack pnpm run test
> ```

---

## 3. Quy trình sử dụng chuẩn (End-to-End)

### Bước 1 — Đăng ký dự án Unity
```powershell
corepack pnpm run factory -- project init `
  --config .\factory.config.yaml `
  --key my-game --name "My Game" `
  --repo-root D:\MyUnityGame --unity-project D:\MyUnityGame `
  --review-gate-mode per_task   # hoặc milestone_only
```

### Bước 2 — Tạo hoặc Import bộ Spec 4 file (`GDD`, `TECH_SPEC`, `ASSET_MANIFEST`, `TASKS`)
```powershell
# Import bộ spec đã soạn sẵn (tất cả task khởi tạo ở trạng thái Created)
corepack pnpm run factory -- tasks import `
  --config .\factory.config.yaml `
  --project my-game --feature market-stall --title "Market Stall" `
  --gdd .\specs\GDD.md --tech-spec .\specs\TECH_SPEC.md `
  --assets .\specs\ASSET_MANIFEST.json --tasks .\specs\TASKS.json `
  --actor lead-dev
```
*(Hoặc dùng `factory spec generate` để tạo bản nháp 4 file bằng LLM mạnh — luôn ở trạng thái `DRAFT`, không tự phê duyệt.)*

### Bước 3 — Phê duyệt Spec bất biến & Xác nhận Source Baseline
```powershell
# Xem chi tiết revision và lấy snapshot hash (64-hex)
corepack pnpm run factory -- spec inspect `
  --config .\factory.config.yaml --project my-game --feature market-stall --revision rev-001

# Phê duyệt revision theo đúng hash
corepack pnpm run factory -- spec approve `
  --config .\factory.config.yaml --project my-game --feature market-stall `
  --revision rev-001 --hash <64-hex-hash> --actor human-reviewer --spec-dir .\specs\rev-001

# Kiểm tra trạng thái source baseline (read-only)
corepack pnpm run factory -- spec verify-baseline `
  --config .\factory.config.yaml --preflight-all --project my-game --json
```

### Bước 4 — Chạy điều phối Task (`0` LLM token cho Control Plane)
```powershell
# Xem trước điều kiện sẵn sàng (read-only, không chạy worker)
corepack pnpm run factory -- run feature `
  --config .\factory.config.yaml --project my-game --feature market-stall `
  --revision rev-001 --hash <64-hex-hash> --actor operator --max-cycles 10 --dry-run

# Thực thi tự động theo DAG (dừng tại cổng Human Review theo review_gate_mode)
corepack pnpm run factory -- run feature `
  --config .\factory.config.yaml --project my-game --feature market-stall `
  --revision rev-001 --hash <64-hex-hash> --actor operator --max-cycles 10 --commit
```
*(Dùng `factory run` để chạy từng task một, hoặc `factory run deterministic` để chỉ chạy task `asset_script` / `ci_build` không gọi LLM.)*

### Bước 5 — Human Review & Theo dõi trạng thái
```powershell
# Xem trạng thái feature, DAG, baseline và tiến độ hoàn thành (Model A, read-only)
corepack pnpm run factory -- status --config .\factory.config.yaml --project my-game --feature market-stall --json

# Duyệt / yêu cầu làm lại / chặn task sau khi tự kiểm tra trên Unity Editor
corepack pnpm run factory -- review `
  --config .\factory.config.yaml --project my-game --task <task-uuid> `
  --decision approve --actor human-reviewer
# Thay --decision bằng `rework` hoặc `block` (bắt buộc kèm --note "lý do")
```

### Bước 6 — Merge nhánh tính năng
```powershell
corepack pnpm run factory -- feature merge `
  --config .\factory.config.yaml --project my-game --feature market-stall `
  --revision rev-001 --hash <64-hex-hash> --actor human-operator
```

### Bước 7 — Release Signing & Publish Gate (Tách biệt, fail-closed)
```powershell
# 1. Phê duyệt release có xác thực mật mã (--signed-approval <file> hoặc --oidc-token-env <ENV_NAME>)
corepack pnpm run factory -- release approve `
  --config .\factory.config.yaml --project my-game --feature market-stall `
  --artifact <artifact-uuid> --channel closed-beta `
  --signed-approval .\approvals\release-approval-signed.json

# 2. Ký bản release Android (yêu cầu FACTORY_RELEASE_SIGNING_ENABLED=true và build release-candidate)
corepack pnpm run factory -- release sign `
  --config .\factory.config.yaml --project my-game --feature market-stall `
  --artifact <artifact-uuid> --channel closed-beta --actor release-manager

# 3. Phê duyệt publish riêng biệt (KHÔNG tự động upload lên store)
corepack pnpm run factory -- publish approve `
  --config .\factory.config.yaml --project my-game --feature market-stall `
  --release-approval <release-approval-uuid> --signed-artifact <signed-artifact-uuid> `
  --store google_play --channel closed-beta `
  --signed-approval .\approvals\publish-approval-signed.json

# 4. Kiểm tra điều kiện publish (read-only)
corepack pnpm run factory -- publish check `
  --config .\factory.config.yaml --project my-game --feature market-stall `
  --signed-artifact <signed-artifact-uuid> --store google_play --channel closed-beta --json
```

---

## 4. Các lệnh tra cứu & khôi phục thường dùng

| Lệnh | Mục đích |
|---|---|
| `factory help` / `version` / `boundaries` | Xem danh sách lệnh, phiên bản và ranh giới module |
| `factory doctor --config <file>` | Kiểm tra PostgreSQL (`0001`–`0009` + role posture), Git, Unity, MCP, Android |
| `factory tasks list` / `status` / `costs` | Xem danh sách task, trạng thái feature, chi phí (read-only) |
| `factory recover --project <key> --slot slot-1 --actor <you> --reason "..."` | Khôi phục sau crash / quarantine / gián đoạn handoff |
| `factory lease clear --project <key> --lease <id> --token <n> --actor <you> --reason "..."` | Giải phóng lease bị kẹt theo đúng fencing token |
| `factory worktree rollback ... --confirm-no-user-changes` | Rollback worktree an toàn (giữ nguyên thư mục Unity `Library/`) |

---

## 5. Tài liệu chi tiết

- **Hướng dẫn CLI đầy đủ:** [docs/cli-usage.md](docs/cli-usage.md)
- **Phân quyền PostgreSQL tối thiểu (`DB-HARDEN-01`):** [docs/postgres-role-hardening.md](docs/postgres-role-hardening.md) & [scripts/provision-postgres-roles.sql](scripts/provision-postgres-roles.sql)
- **Chính sách ký & xác thực phê duyệt (`SEC-CLI-01`):** [docs/release-signing-policy.md](docs/release-signing-policy.md)
- **Checklist QA thủ công trên thiết bị Android thật:** [docs/ANDROID_MANUAL_QA_CHECKLIST.md](docs/ANDROID_MANUAL_QA_CHECKLIST.md)
- **Kiến trúc đã phê duyệt:** [docs/architecture/MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md](docs/architecture/MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md)
