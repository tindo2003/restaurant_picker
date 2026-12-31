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

> Note: Weekly `live-eval.yml` is **Bedrock-only** and does NOT require `GOOGLE_PLACES_API_KEY` in GitHub Secrets. The OIDC trust policy is scoped strictly to `refs/heads/main`.

## 3. Grant the Existing EC2 Instance Profile `s3:PutObject` on `telemetry/*`

Attach the narrowly scoped inline policy to the IAM role used by `i-097c6f8a89623e58b` (replace `<EC2_ROLE_NAME>` with the instance profile's role name):

```bash
aws iam put-role-policy \
  --role-name <EC2_ROLE_NAME> \
  --policy-name DishMapEc2TelemetryPutS3 \
  --policy-document file://deploy/iam/ec2-telemetry-s3-policy.json
```

On the EC2 host (`.env` or systemd `Environment=`), ensure `USE_AWS_IAM_ROLE=true` is set (required so the server uses the EC2 Instance Profile without static AWS keys). Telemetry export is then enabled automatically when `LOCAL_MENU_DB_S3_URI` is configured, or you can override the destination via `TELEMETRY_S3_BUCKET` / `TELEMETRY_S3_PREFIX=telemetry/`.
