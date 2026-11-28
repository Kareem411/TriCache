#include <assert.h>

#include "libCacheSim/evictionAlgo.h"

static void check_segment_accounting(common_cache_params_t params, request_t *request) {
  cache_t *cache = SLRU_init(params, "seg-size=1:4");
  request->obj_size = 200;
  request->obj_id = 1;
  assert(!cache->get(cache, request));
  assert(cache->remove(cache, 1));
  assert(!cache->remove(cache, 1));
  request->obj_id = 2;
  assert(!cache->get(cache, request));
  const cache_obj_t *object = cache->find(cache, request, false);
  assert(object && object->SLRU.lru_id == 0);
  assert(cache->get_occupied_byte(cache) == 200);
  cache->cache_free(cache);
}

static void check_empty_main_cache(common_cache_params_t params, request_t *request) {
  cache_t *cache = WTinyLFU_init(params, NULL);
  // 110 objects fill the 990-byte main cache after the window cycles.
  request->obj_size = 9;
  for (obj_id_t id = 1; id <= 112; id++) {
    request->obj_id = id;
    assert(!cache->get(cache, request));
  }
  for (obj_id_t id = 1; id <= 112; id++) cache->remove(cache, id);
  assert(cache->get_occupied_byte(cache) == 0);
  for (obj_id_t id = 113; id <= 224; id++) {
    request->obj_id = id;
    assert(!cache->get(cache, request));
  }
  assert(cache->get_occupied_byte(cache) > 0);
  cache->cache_free(cache);
}

int main(void) {
  common_cache_params_t params = default_common_cache_params();
  params.cache_size = 1000;
  params.hashpower = 12;
  params.default_ttl = 0;
  params.consider_obj_metadata = false;
  request_t *request = new_request();
  check_segment_accounting(params, request);
  check_empty_main_cache(params, request);
  free_request(request);
  return 0;
}
