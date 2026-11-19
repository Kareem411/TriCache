ARG LIBCACHE_SIM_COMMIT=4b66d9779f93ca9a9ead72b484fdaf754cbfd809
ARG NODE_IMAGE=node:24.22.1-bookworm-slim@sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c
FROM ${NODE_IMAGE}
ARG LIBCACHE_SIM_COMMIT
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    build-essential ca-certificates cmake git libglib2.0-dev \
    libzstd-dev ninja-build pkg-config \
  && rm -rf /var/lib/apt/lists/*
RUN git init /src \
  && cd /src \
  && git remote add origin https://github.com/1a1a11a/libCacheSim.git \
  && git fetch --depth 1 origin "${LIBCACHE_SIM_COMMIT}" \
  && git checkout --detach FETCH_HEAD \
  && test "$(git rev-parse HEAD)" = "${LIBCACHE_SIM_COMMIT}"
COPY bench/public-trace/adapter/libcachesim-removals.patch /tmp/libcachesim-removals.patch
RUN cd /src \
  && git apply /tmp/libcachesim-removals.patch \
  && cmake -G Ninja -B _build -DCMAKE_BUILD_TYPE=Release \
        -DBUILD_SHARED_LIBS=OFF -DENABLE_TESTS=OFF -DUSE_HUGEPAGE=OFF \
        -DSUPPORT_TTL=OFF -DOPT_SUPPORT_ZSTD_TRACE=ON \
  && ninja -C _build libCacheSim
COPY bench/public-trace/adapter/main.c bench/public-trace/adapter/check-removals.c /tmp/adapter/
RUN set -eu; \
    for source in main check-removals; do \
      gcc -O2 -Wall -Wextra -std=gnu11 $(pkg-config --cflags glib-2.0) \
        -isystem /src/libCacheSim/include -isystem /src/libCacheSim -isystem /src/libCacheSim/utils/include \
        -c "/tmp/adapter/${source}.c" -o "/tmp/adapter/${source}.o"; \
      g++ "/tmp/adapter/${source}.o" /src/_build/liblibCacheSim.a \
        $(pkg-config --libs glib-2.0) -lzstd -lm -ldl -pthread -o "/tmp/adapter/${source}"; \
    done; \
    timeout --kill-after=2s 10s /tmp/adapter/check-removals; \
    mv /tmp/adapter/main /usr/local/bin/public-trace-baseline
WORKDIR /work
ENTRYPOINT ["/usr/bin/timeout", "--kill-after=2s", "30s", "/usr/local/bin/public-trace-baseline"]
