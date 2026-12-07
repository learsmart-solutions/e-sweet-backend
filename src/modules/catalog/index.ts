// Public surface of the catalog module. Other modules import only from this file.
export { menuRoutes } from './routes';
export { getMenu, seedCatalog } from './service';
export type { CategorySeed, ItemSeed } from './repo';
