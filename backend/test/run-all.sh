#!/bin/bash
# One Jest process per spec file: isolates the native ONNX/Prisma engines so one file can't take the others down.
cd "$(dirname "$0")/.."
fail=0
for f in test/*.spec.ts; do
  echo "=== $f"
  npx jest --runInBand "$f" 2>&1 | grep -E "✓|✕|Tests:|●.*›" || true
  [ "${PIPESTATUS[0]}" -eq 0 ] || fail=1
done
exit $fail
