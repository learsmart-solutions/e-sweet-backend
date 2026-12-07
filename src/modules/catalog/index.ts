// Public surface of the catalog module. Other modules import only from this file.
export { adminMenuRoutes, menuRoutes } from './routes';
export {
  clearSoldOut,
  createCategory,
  createMenuItem,
  getMenu,
  listMenuForAdmin,
  markSoldOut,
  seedCatalog,
  setCategoryArchived,
  setMenuItemArchived,
  updateCategory,
  updateMenuItem,
  type AdminOptions,
} from './service';
export type { CategorySeed, ItemSeed } from './repo';
