#!/bin/bash
# Builds pgvector for the bundled embedded Postgres (macOS/Linux dev only; with Docker use pgvector/pgvector image instead).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NATIVE="$(ls -d "$ROOT"/node_modules/@embedded-postgres/*/native | head -1)"
PGV="$("$NATIVE/bin/postgres" --version | awk '{print $3}')"
W="$ROOT/.data/pgvector-build"; mkdir -p "$W"; cd "$W"
[ -d "postgresql-$PGV" ] || { curl -fsSL "https://ftp.postgresql.org/pub/source/v$PGV/postgresql-$PGV.tar.bz2" | tar xj; }
[ -d pgvector-0.8.0 ] || { curl -fsSL https://github.com/pgvector/pgvector/archive/refs/tags/v0.8.0.tar.gz | tar xz; }
if [ ! -f "postgresql-$PGV/src/include/pg_config.h" ]; then
  (cd "postgresql-$PGV" && ./configure --without-icu --without-readline --without-zlib >/dev/null && make -C src/backend generated-headers >/dev/null)
fi
INC="$W/postgresql-$PGV/src/include"
EXT=dylib; [ "$(uname)" = Linux ] && EXT=so
OS_INC="$INC/port/$( [ "$(uname)" = Darwin ] && echo darwin || echo linux )"; [ -d "$OS_INC" ] || OS_INC="$INC"
cd pgvector-0.8.0
SRC=$(ls src/*.c)
clang -O2 -fPIC -I"$INC" -I"$OS_INC" -I"$INC/port" -DUSE_ASSERT_CHECKING= -bundle -undefined dynamic_lookup -o vector.$EXT $SRC 2>&1 | grep -v warning || true
mkdir -p "$NATIVE/lib/postgresql" "$NATIVE/share/postgresql/extension"
cp vector.$EXT "$NATIVE/lib/postgresql/vector.$EXT"
cp vector.control "$NATIVE/share/postgresql/extension/"; cp sql/vector--*.sql "$NATIVE/share/postgresql/extension/"; cp sql/vector.sql "$NATIVE/share/postgresql/extension/vector--0.8.0.sql"
echo "pgvector installed into $NATIVE"
