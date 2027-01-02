# DishMap Continuous Evaluation — AWS IAM OIDC & Telemetry Setup Runbook

This directory contains least-privilege IAM policy templates for:
1. **GitHub Actions Weekly Live Eval (`live-eval.yml`)** via AWS OIDC (zero static AWS keys in GitHub Secrets).
2. **EC2 In-Process Telemetry Exporter (`4A` → `4C`)** writing anonymized daily JSONL to `s3://dishmap-menu-index-236553837104/telemetry/`.

---

## 1. Create GitHub OIDC Identity Provider (one-time per AWS account)

Check if the GitHub OIDC provider already exists:

```bash
aws iam list-open-id-connect-providers --query "OpenIDConnectProviderList[?contains(Arn, 'token.actions.githubusercontent.com')]"
```

If empty, create it:

```bash
aws iam create-open-id-connect-provider \
  --url https://token.actions.githubusercontent.com \
  --client-id-list sts.amazonaws.com \
  --thumbprint-list 6938fd4d98bab03faadb97b34396831e3780aea1
```

## 2. Create the Least-Privilege GitHub Actions Eval Role

```bash
aws iam create-role \
  --role-name DishMapGitHubEvalRole \
  --assume-role-policy-document file://deploy/iam/github-actions-eval-oidc-trust.json

aws iam put-role-policy \
  --role-name DishMapGitHubEvalRole \
  --policy-name DishMapEvalS3AndBedrock \
  --policy-document file://deploy/iam/github-actions-eval-policy.json
```

Copy the resulting Role ARN (`arn:aws:iam::236553837104:role/DishMapGitHubEvalRole`) and save it as a GitHub Repository Secret:
- **GitHub Repo → Settings → Secrets and variables → Actions → New repository secret**
- Name: `AWS_EVAL_ROLE_ARN`
- Value: `arn:aws:iam::236553837104:role/DishMapGitHubEvalRole`

## 2b. Create the Dedicated Least-Privilege PR Prompt Eval Role (`DishMapGitHubPrEvalRole`)

To keep S3 write permissions (`s3:PutObject` on `eval/*`) and `telemetry/*` / `scc-menus-compact.db` read access strictly isolated to `refs/heads/main` (`DishMapGitHubEvalRole`), create a separate read-only, Bedrock-only role for `.github/workflows/pr-prompt-eval.yml` (`eval:drift` + `eval --current-only`):

```bash
aws iam create-role \
  --role-name DishMapGitHubPrEvalRole \
  --assume-role-policy-document file://deploy/iam/github-actions-pr-eval-oidc-trust.json

aws iam put-role-policy \
  --role-name DishMapGitHubPrEvalRole \
  --policy-name DishMapPrEvalBedrockAndReadHistory \
  --policy-document file://deploy/iam/github-actions-pr-eval-policy.json
```

Save the resulting Role ARN as a GitHub Repository Secret:
- **GitHub Repo → Settings → Secrets and variables → Actions → New repository secret**
- Name: `AWS_PR_EVAL_ROLE_ARN`
- Value: `arn:aws:iam::236553837104:role/DishMapGitHubPrEvalRole`

> Note: Both `live-eval.yml` and `pr-prompt-eval.yml` are **Bedrock-only** and do NOT require `GOOGLE_PLACES_API_KEY` in GitHub Secrets. `pr-prompt-eval.yml` explicitly blocks untrusted fork PRs (`github.event.pull_request.head.repo.full_name == github.repository`), uses `AWS_PR_EVAL_ROLE_ARN` exclusively (skipping gracefully if unset rather than falling back to the S3-write-capable `AWS_EVAL_ROLE_ARN`), and only grants `bedrock:InvokeModel` plus read-only `s3:GetObject` on `eval/eval-history.jsonl`.

## 3. Grant the Existing EC2 Instance Profile `s3:PutObject` on `telemetry/*`

Attach the narrowly scoped inline policy to the IAM role used by `i-097c6f8a89623e58b` (replace `<EC2_ROLE_NAME>` with the instance profile's role name):

```bash
aws iam put-role-policy \
  --role-name <EC2_ROLE_NAME> \
  --policy-name DishMapEc2TelemetryPutS3 \
  --policy-document file://deploy/iam/ec2-telemetry-s3-policy.json
```

On the EC2 host (`.env` or systemd `Environment=`), ensure `USE_AWS_IAM_ROLE=true` is set (required so the server uses the EC2 Instance Profile without static AWS keys). Telemetry export is then enabled automatically when `LOCAL_MENU_DB_S3_URI` is configured, or you can override the destination via `TELEMETRY_S3_BUCKET` / `TELEMETRY_S3_PREFIX=telemetry/`.

## 4. Activate First-Party Telemetry Admin UI & Daily SQLite S3 Backups on EC2

PR #4 adds a dedicated SQLite telemetry store (`data/telemetry.db`), a token-gated Admin Web UI (`/api/admin/telemetry/ui`, fail-closed `503` when unset), and daily worker-thread `VACUUM INTO` gzipped snapshot backups to S3.

Add these variables to `/opt/dishmap/.env` on EC2 and run `deploy/ec2-redeploy.sh`:

```bash
# Generate a strong secret (e.g. `openssl rand -hex 32`) to enable /api/admin/telemetry/ui & /api/admin/telemetry/*
TELEMETRY_ADMIN_TOKEN=<random-32-byte-hex-secret>

# Daily gzipped SQLite snapshot destination (telemetry-YYYY-MM-DD.db.gz + telemetry-latest.db.gz)
TELEMETRY_S3_BACKUP_URI=s3://dishmap-menu-index-236553837104/telemetry/backups/

# Express proxy hop count behind Caddy/ALB (defaults to 1)
TRUST_PROXY=1
```

- **IAM compatibility:** No additional IAM permissions are required beyond `DishMapEc2TelemetryPutS3` above (`s3:PutObject` on `telemetry/*`). Updating `telemetry-latest.db.gz` attempts `CopyObject` first and automatically falls back to a second streamed `PutObject` on `403 AccessDenied` under write-only IAM policies.
- **Verify:** `curl -s https://dishmap-50-112-93-136.sslip.io/api/health | jq .telemetry` should report `"enabled": true`, `"adminUiEnabled": true`, and `"s3BackupEnabled": true`.

