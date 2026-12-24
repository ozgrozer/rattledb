# RattleDB container image (linux/amd64).
#
# Rattle compiles to statically linked x86-64 Linux machine code, so the runtime
# image can be "scratch": it contains only the rattledb binary.
#
# 1. Build the binary on x86-64 Linux (see README.md, "How to install"):
#      bazel build //:rattledb_fast
#      cp -L bazel-bin/rattledb_fast ./rattledb
#    (or use the proved build: bazel build //:rattledb && cp -L bazel-bin/rattledb ./rattledb)
#
# 2. Build the image (on macOS or Windows, Docker/OrbStack runs it through
#    linux/amd64 emulation such as Rosetta 2):
#      docker build --platform linux/amd64 -t rattledb .
#
# 3. Run the HTTP/JSON server, keeping the database in a named volume:
#      docker run --rm --platform linux/amd64 -p 127.0.0.1:5439:5439 -v rattledb-data:/data rattledb
#
#    Then connect to http://127.0.0.1:5439 (for example from the Next.js + Drizzle
#    notes example). To use a folder on the host instead of a volume, replace
#    "-v rattledb-data:/data" with "-v "$PWD/data:/data"".

FROM scratch

# Path of the statically linked binary inside the build context.
ARG RATTLEDB_BIN=rattledb
COPY ${RATTLEDB_BIN} /rattledb

# Database files live in /data (app.rdb and its WAL).
VOLUME /data
EXPOSE 5439

ENTRYPOINT ["/rattledb"]
CMD ["--serve", "--host", "0.0.0.0", "--port", "5439", "--db", "/data/app.rdb"]
