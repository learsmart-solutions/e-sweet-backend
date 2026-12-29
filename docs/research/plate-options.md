# Research: plate options (protein and sides)

Status: for Ola's approval, 17 Dec 2026. Built on Heritage's request "API request: plate options (protein + sides)". Which dishes get which options, and their prices, are still with Heritage and the kitchen: they become data, not code.

## 1. The problem

A customer ordering jollof picks a protein (chicken, turkey, goat) and up to three sides, each of which may cost extra. The server prices every order itself, so it must know each dish's choices, check what was picked, price the plate as dish plus options, and keep a copy of the picks on the order for the kitchen, the receipt and order history. Today a dish can appear only once in a bag and once in an order (`order_items` has the key `(order_id, menu_item_id)`), so two jollof plates with different proteins can't even be stored.

## 2. Sources

1. [Square Catalog API: CatalogModifierList](https://developer.squareup.com/reference/square/objects/CatalogModifierList) and [Enable item customization with modifiers](https://developer.squareup.com/docs/catalog-api/enable-modifiers-on-items): modifier lists shared across items, with `min_selected_modifiers` and `max_selected_modifiers` (0 = no limit). Since 2025-05-21 these replace the old single/multiple `selection_type`. Item-level overrides come through `CatalogItemModifierListInfo`.
2. [Square Orders API: OrderLineItemModifier](https://developer.squareup.com/reference/square/objects/OrderLineItemModifier): each order line carries its modifiers, each with a name and `base_price_money`. The modifier total is its price times the line's quantity.
3. [Uber Eats Menu API](https://developer.uber.com/docs/eats/references/api/v2/get-eats-stores-storeid-menu) and [example payloads](https://developer.uber.com/docs/eats/references/api/v2/example-menu-payloads): `modifier_groups` with `quantity_info` limits, referenced by id from items, and per-item overrides of a group's maximum.
4. [Toast: modifier groups](https://doc.toasttab.com/openapi/menus/tag/Data-definitions/schema/ModifierGroup/): the same group, min and max selections, and options model.
5. [PostgreSQL: constraints](https://www.postgresql.org/docs/current/ddl-constraints.html) and [JSON types](https://www.postgresql.org/docs/current/datatype-json.html): foreign keys and checks for the catalog, and jsonb as the alternative for snapshots.

What they agree on: groups with min and max, attached to dishes, and the name and price copied onto the order line. Nested modifiers, per-location menus and channel-specific prices (Square, Uber) are built for chains. e'sweet has one kitchen and one menu, so they're left out.

## 3. Approaches

| | A. Group and option tables, picks copied to an order table (chosen) | B. jsonb on `menu_items` and on `order_items` | C. Sides as menu items linked to dishes |
|---|---|---|---|
| How | `option_groups` (label, min, max), `options` (group, name, price, sold out, archived), `menu_item_option_groups` (dish ↔ group, position). Orders: `order_item_options` with the group label, name and price as picked. | Each dish holds its groups and options as JSON; each order line holds its picks as JSON. | An option is a `menu_items` row; a link table says which dishes may take it, and its menu price is the add-on price. |
| What can go wrong | More tables and joins; the admin needs screens for them (Heritage's question 4). | No foreign keys, so an option can't be marked sold out once for every dish. Editing JSON in place risks bad shapes, and the shape is checked only in code. Reports can't count "turkey sold" without unpacking JSON. | A side's price on its own and as an add-on are often different (Dodo is ₦800 alone and ₦500 on a plate). Proteins aren't menu items at all. Packs, sold-out and pricing rules get tangled with dishes. |
| Complexity | Medium: 4 new tables, 1 key change. | Low to start, high to keep correct. | Medium, with confusing rules. |
| Fit for Workers + Postgres | Good: one more join in the pricing read, all checked in one transaction. | Works, but gives up the database checks we rely on elsewhere. | Poor fit for the request. |

## 4. The choice: A

**Catalog** (catalog module):
- `option_groups`: id, slug (`protein`, `sides`), label, `min_picks` (≥ 0), `max_picks` (null = no limit, else ≥ `min_picks` and ≥ 1), archived_at.
- `options`: id, group_id, name, `price_kobo` (≥ 0; 0 for the default protein), position, `sold_out_on` (Lagos date, the same rule as dishes), archived_at.
- `menu_item_option_groups`: (menu_item_id, group_id) primary key, position. Groups are shared, so "Protein" is defined once and attached to several dishes. Marking turkey sold out covers every dish.
- `GET /menu`: each item gets `optionGroups: [{ id, slug, label, min, max, options: [{ id, name, priceKobo, available }] }]`, empty when it has none. Prices are in **kobo**, like every other price in the API (the request said naira). The site already divides `priceKobo`.

**Bag and pricing** (checkout):
- A cart line becomes `{ menuItemId, quantity, optionIds?: uuid[] (≤ 10; an id sent twice is two portions, each charged and counted toward its group's max), note?: string (≤ 140, trimmed) }`. Both may also be null, which means none.
- Counter lines (`POST /counter/orders`) also take `ownPack` (true: the customer brought a pack, so none is counted) and `extraPortionIds` (menu item ids of other dishes on the same plate, ≤ 10, repeats are portions). An extra portion costs its dish's `extraPortionPriceKobo` (set by admins; null means the dish's own price), adds no pack, needs none of that dish's own picks, and is saved as a pick labelled "Extra portion". Web lines don't have either.
- **Custom plates** (web and counter): a line with `portionIds` (menu item ids, up to 10, repeats are portions) is built from portions: 1× jollof and 2× fried rice, with proteins and sides, on one plate. Every portion costs its dish's `extraPortionPriceKobo`, and no dish is charged at its full price. Only dishes with that price set (above ₦0) can be portions; the menu says so with `customPlate: true`, and the site and till show the option only when some dish has it. `menuItemId` must be one of the portions (`order_items` needs a dish). Picks may come from any of the dishes' groups, each group counting once. The line is saved as "Custom plate" with its portions as picks labelled "Portion", so the kitchen, receipts and order history show it without changes, and there is no migration. One pack per plate. With `portionIds: []` there is no dish on it, only picks (just protein, or sides): `menuItemId` is any dish with `customPlate: true` whose groups offer them, it isn't charged and may be sold out, at least one pick is needed, and groups keep their max but not their min.
- The "each dish once" rule goes: the same dish may be on several lines (one plate each, or quantity > 1 for identical plates). The bag stays at most 30 lines.
- `priceCart` stays pure and checks each line:
  - every picked option belongs to a group attached to that dish;
  - each group's count is between its min and max;
  - no picked option is archived or sold out today.
  - A missing protein or too many sides gets a new code, `OPTIONS_INVALID` (422, field `items.<i>.optionIds`, with a message naming the group). A sold-out option gets `ITEM_UNAVAILABLE`, as a dish does. On the menu, a dish whose required group has no option left today shows `soldOutToday: true`, so customers can't add what checkout would refuse. Since picks can repeat, one option fills any `min` (2× Chicken for a min of 2).
- **Guards in the admin** (so the owner can't make a dish nobody can order): attaching a required group with no live option, making such a group required, restoring it onto a dish, and archiving the last live option of a required group that is live and on a dish are each refused with `CONFLICT` (409). Archiving locks the group, so two admins archiving its last two options are taken one at a time. `min` is at most 10, the picks one line can carry.
- Line price: `unitPriceKobo = dish price + sum(option prices)`, and the line total is that times quantity, all through `shared/money.ts`. The quote line also returns `basePriceKobo` and `options: [{ id, groupLabel, name, priceKobo }]`, so the bag can show the server's price for each plate.
- **Packs (assumed, to confirm with Heritage):** options go in the dish's pack, so they add no pack fee. Dishes' packs work as today.

**Orders** (orders module, migration):
- `order_items` key changes from `(order_id, menu_item_id)` to `(order_id, position)`. Positions are already 0, 1, 2… per order, so existing rows fit. Add `note text null`.
- `unit_price_kobo` holds one **plate's** price (dish plus picks) at the time, so every existing reader (order view, receipt, kitchen) still gets line total = unit price × quantity. (Changed while building PR 2: the first draft kept only the dish's price there.) A new `order_item_options` table holds `(order_id, position)` → order_items, option_id (no foreign key, so the copy stands on its own whatever happens to the option later; `order_items.menu_item_id`, by contrast, has one since migration 0008), group_label, name, price_kobo, pick_position.
- The order total is computed exactly as the quote is, inside the existing order transaction. Nothing new runs outside it.
- Read side: `/me/orders`, order detail, the kitchen board and the receipt show "Turkey · Dodo, Moi-moi" and the note under the dish. Older orders simply have no options.

**Failure cases it must survive:**
- **Retry or double tap:** the existing idempotency key covers the whole body, picks included, so a retry gets the same order and a changed body gets the existing mismatch error.
- **Option sold out or price changed between quote and order:** the order reprices from the database in its own transaction. A sold-out option is refused, and a price change shows up in the server's total (as with dishes today).
- **Client-sent prices:** never read. Only ids go in.
- **Option moved to another group or detached from the dish:** the pick no longer belongs, so it gets `OPTIONS_INVALID`. Old orders are unaffected thanks to their copies.
- **Old site or admin still sending lines without `optionIds`:** fine for dishes with no required group. A dish with a required protein would refuse them. So the rollout order is: **the API first, with #42 (checkout and order copies) and #44 (picks on the kitchen board, receipt and order views) both deployed and no groups attached**, so nothing changes; then the site and the admin's counter screen ship and send `optionIds`; then the owner attaches the groups (#45). #42 alone stores the picks, but without #44 the kitchen wouldn't see them. The admin's counter orders need the same picker, and that's Heritage's side.
- **Concurrent sold-out toggle while an order is placed:** the same as dishes today. Whichever commits first wins, and nothing is left half-written.

**Rejected:** B, for the reasons in the table. C, because add-on prices differ from stand-alone prices and proteins aren't menu items. Square and Uber features like nested modifiers and per-channel prices are built for a scale we don't have.

## 5. Test plan

Unit (`priceCart`, pure):
1. A dish with no groups prices as today. An empty `optionIds` is the same as none.
2. Jollof + turkey (₦500) + dodo (₦500) + moi-moi (₦1,000) = dish + ₦2,000, times quantity. Totals match `shared/money.ts`.
3. A required protein missing → `OPTIONS_INVALID` on `items.0.optionIds`, naming Protein.
4. Two proteins when max is 1, or four sides when max is 3 → `OPTIONS_INVALID`. Exactly the max → accepted.
5. Max null (no limit) accepts many. Min 0 accepts none.
6. An option from a group not attached to this dish, or an unknown id → `OPTIONS_INVALID`.
7. A sold-out-today option → `ITEM_UNAVAILABLE`. Sold out yesterday → fine. Archived → refused.
8. The same option twice in one line is two portions: both are charged and count toward the group's max (changed from 422 so the counter can sell 2× Chicken).
9. Options add no pack: two plates = two packs, whatever the sides.
10. A total above MAX_KOBO through option prices → the existing "bag too large" error.

Integration (real Postgres):
11. `GET /menu` returns groups in position order, options with `available`, and nothing archived.
12. The quote returns `basePriceKobo`, `options` and `unitPriceKobo` for each line.
13. An order with two jollof lines with different picks stores two `order_items` rows and their option rows, and the total equals the quote.
14. Retrying with the same idempotency key and body returns the same order with no second rows. Changing only the picks with the same key → the existing mismatch error.
15. A price change after the quote → the order charges the new price, and the stored copy keeps it after a later price change.
16. Archiving an option afterwards: the old order still shows it by name.
17. `/me/orders`, the kitchen board and the receipt show the picks and the note. An order from before the migration shows none.
18. The migration on a copy of staging data: the key change succeeds and positions stay unique.
19. A dish with a required group refuses a line without picks (the reason for the rollout order).

## Delivery

Three PRs, each under ~400 lines where possible:
1. Catalog tables, the migration and `optionGroups` on `GET /menu`.
2. The cart line shape, pricing, the order key change and the copies, and the quote response.
3. The read side: `/me/orders`, the kitchen board, the receipt. (Order emails don't list items today.)

A fourth, admin endpoints to manage groups and options (with audit rows), only if Heritage says yes to question 4. Until then, options are loaded by a seed script once his answers arrive.

Open: the pack assumption above; the limit on note length (140); whether counter orders need notes.
