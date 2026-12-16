export function createCache() {
  const values = new Map();
  return {
    async getOrLoad(key, loader) {
      if (values.has(key)) {
        return values.get(key);
      }
      const value = await loader(key);
      values.set(key, value);
      return value;
    },
    get size() {
      return values.size;
    },
  };
}
