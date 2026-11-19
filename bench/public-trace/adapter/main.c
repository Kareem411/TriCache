#define _GNU_SOURCE
#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "libCacheSim/evictionAlgo.h"

/* The TypeScript adapter emits numeric CSV with one row per policy action.
 * Use the upstream cache operations and keep read denominators independent of writes. */
static void run(const char *path, const char *algorithm, uint64_t capacity) {
  common_cache_params_t params = default_common_cache_params();
  params.cache_size = capacity;
  params.hashpower = 16;
  params.default_ttl = 0;
  params.consider_obj_metadata = false;
  cache_t *cache = create_cache_by_name(algorithm, params, NULL);
  FILE *input = fopen(path, "r");
  if (!cache || !input) {
    fprintf(stderr, "Could not initialize policy or open normalized trace\n");
    exit(EXIT_FAILURE);
  }
  request_t *request = new_request();
  uint64_t reads = 0, misses = 0, read_bytes = 0, miss_bytes = 0, events = 0;
  char line[128];
  while (fgets(line, sizeof(line), input)) {
    int phase, offset = 0;
    char op;
    uint64_t id;
    int64_t time, bytes;
    if (sscanf(line, "%d,%c,%" SCNd64 ",%" SCNu64 ",%" SCNd64 "%n",
               &phase, &op, &time, &id, &bytes, &offset) != 5 ||
        strcmp(line + offset, "\n") || phase < 0 || phase > 1 || bytes < 1 ||
        time < 0 || time > UINT32_MAX ||
        (op != 'r' && op != 'm' && op != 'd' && op != 'w')) {
      fprintf(stderr, "Invalid normalized event at row %" PRIu64 "\n", events + 1);
      exit(EXIT_FAILURE);
    }
    events++;
    request->clock_time = time;
    request->obj_id = id;
    request->obj_size = bytes;
    if (op != 'r') cache->remove(cache, id);
    if (op == 'd') continue;
    const bool hit = op != 'm' && cache->get(cache, request);
    if (phase && (op == 'r' || op == 'm')) {
      reads++;
      read_bytes += bytes;
      if (!hit) {
        misses++;
        miss_bytes += bytes;
      }
    }
  }
  if (ferror(input) || !reads) {
    fprintf(stderr, "No measured reads or failed to read normalized trace\n");
    exit(EXIT_FAILURE);
  }
  printf("PUBLIC_TRACE_RESULT {\"capacityBytes\":%" PRIu64 ",\"events\":%" PRIu64
         ",\"reads\":%" PRIu64 ",\"misses\":%" PRIu64 ",\"readBytes\":%" PRIu64
         ",\"missBytes\":%" PRIu64 "}\n", capacity, events, reads, misses, read_bytes, miss_bytes);
  free_request(request);
  cache->cache_free(cache);
  fclose(input);
}

int main(int argc, char **argv) {
  if (argc != 4) {
    fprintf(stderr, "usage: public-trace-baseline TRACE ALGORITHM CAPACITY_BYTES\n");
    return EXIT_FAILURE;
  }
  const uint64_t capacity = strtoull(argv[3], NULL, 10);
  if (!capacity || capacity > 32 * 1024 * 1024) return EXIT_FAILURE;
  run(argv[1], argv[2], capacity);
  return EXIT_SUCCESS;
}
