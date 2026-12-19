import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { quote } from '../../src/modules/checkout';
import { MAX_KOBO } from '../../src/shared/money';
import { fixedClock } from '../../src/shared/time';
import { connect, type Connection } from './harness';
import { ID, NOON, putMenu, restoreMenuAndStore, setStore } from './order-fixtures';
import {
  makeAdmin,
  makeStaff,
  resetStaffTables,
  signedIn,
  staffClient,
  type TestStaff,
} from './staff-app';

// The owner manages plate options (Protein, Sides) from the admin. Drives the real app, so writes
// commit: every test starts from the order fixtures' menu with no option groups.
let conn: Connection;
const client = staffClient();

let admin: TestStaff;
let adminCookie: string;
let chefCookie: string;

const clearOptions = () =>
  conn.client.query('truncate menu_item_option_groups, menu_options, option_groups cascade');

beforeAll(async () => {
  conn = await connect();
  await resetStaffTables(conn.client);
  admin = await makeAdmin(conn.db);
  adminCookie = await signedIn(client, admin);
  chefCookie = await signedIn(client, await makeStaff(conn.db, client, 'chef'));
}, 120_000);
beforeEach(async () => {
  await clearOptions();
  await putMenu(conn.client);
  await setStore(conn.client);
});
afterAll(async () => {
  if (conn) {
    await clearOptions();
    await restoreMenuAndStore(conn.client);
    await resetStaffTables(conn.client);
  }
  await conn?.end();
});

type Group = {
  id: string;
  slug: string;
  label: string;
  min: number;
  max: number | null;
  archived: boolean;
  options: Option[];
  menuItemIds: string[];
};
type Option = {
  id: string;
  slug: string;
  name: string;
  priceKobo: number;
  sortOrder: number;
  soldOutToday: boolean;
  archived: boolean;
};

const call = (method: string, path: string, body?: unknown) =>
  client.call(method, path, { cookie: adminCookie, body });
const errorOf = async (res: Response) =>
  ((await res.json()) as { error: { code: string; field: string | null } }).error;

const newGroup = async (body: object): Promise<Group> => {
  const res = await call('POST', '/admin/option-groups', body);
  expect(res.status).toBe(201);
  return ((await res.json()) as { group: Group }).group;
};
const newOption = async (groupId: string, body: object): Promise<Option> => {
  const res = await call('POST', `/admin/option-groups/${groupId}/options`, body);
  expect(res.status).toBe(201);
  return ((await res.json()) as { option: Option }).option;
};
const attach = (itemId: string, groupIds: string[]) =>
  call('PUT', `/admin/menu-items/${itemId}/option-groups`, { groupIds });

/** Protein (exactly one: Chicken free, Turkey ₦500) and Sides (any: Dodo ₦500). */
const proteinAndSides = async () => {
  const protein = await newGroup({ label: 'Protein', min: 1, max: 1 });
  const chicken = await newOption(protein.id, { name: 'Chicken', priceKobo: 0 });
  const turkey = await newOption(protein.id, { name: 'Turkey', priceKobo: 50000, sortOrder: 1 });
  const sides = await newGroup({ label: 'Sides' });
  const dodo = await newOption(sides.id, { name: 'Dodo', priceKobo: 50000 });
  return { protein, chicken, turkey, sides, dodo };
};

const publicItem = async (itemId: string) => {
  const menu = (await (await client.call('GET', '/menu')).json()) as {
    categories: {
      items: {
        id: string;
        optionGroups: { slug: string; options: { name: string; available: boolean }[] }[];
      }[];
    }[];
  };
  return menu.categories.flatMap((c) => c.items).find((i) => i.id === itemId)!;
};
const quoteJollof = (optionIds?: string[]) =>
  quote(conn.db, fixedClock(NOON), {
    fulfilmentType: 'pickup',
    items: [{ menuItemId: ID.jollof, quantity: 1, ...(optionIds ? { optionIds } : {}) }],
  });
const auditActions = async (entityId: string) =>
  (
    await conn.client.query<{ action: string; actor_id: string }>(
      'select action, actor_id from audit_log where entity_id = $1 order by id',
      [entityId],
    )
  ).rows;

// audit_log is append-only and the fixture dish keeps its id across tests: count from a mark.
const auditMark = async () =>
  Number(
    (await conn.client.query<{ id: string | null }>('select max(id)::text as id from audit_log'))
      .rows[0]!.id ?? 0,
  );
const dishGroupAudits = async (since: number) =>
  (
    await conn.client.query<{ before: object; after: object }>(
      `select before, after from audit_log
        where entity_id = $1 and action = 'menu_item.option_groups_set' and id > $2 order by id`,
      [ID.jollof, since],
    )
  ).rows;

/** Every options route, with a valid body, so only the role decides the answer. */
const optionRoutes = async (): Promise<[string, string, unknown?][]> => {
  const { protein, chicken } = await proteinAndSides();
  return [
    ['GET', '/admin/option-groups'],
    ['POST', '/admin/option-groups', { label: 'Drinks' }],
    ['PATCH', `/admin/option-groups/${protein.id}`, { label: 'Meat' }],
    ['POST', `/admin/option-groups/${protein.id}/archive`],
    ['POST', `/admin/option-groups/${protein.id}/restore`],
    ['POST', `/admin/option-groups/${protein.id}/options`, { name: 'Fish', priceKobo: 0 }],
    ['PATCH', `/admin/options/${chicken.id}`, { priceKobo: 1 }],
    ['POST', `/admin/options/${chicken.id}/archive`],
    ['POST', `/admin/options/${chicken.id}/restore`],
    ['PUT', `/admin/options/${chicken.id}/sold-out`],
    ['DELETE', `/admin/options/${chicken.id}/sold-out`],
    ['PUT', `/admin/menu-items/${ID.jollof}/option-groups`, { groupIds: [protein.id] }],
  ];
};

describe('option routes refuse everyone but admins', () => {
  it('answers 401 without a session and 403 to a chef, on every route, changing nothing', async () => {
    const routes = await optionRoutes();
    const before = await conn.client.query('select * from menu_options order by id');
    for (const [method, path, body] of routes) {
      expect((await client.call(method, path, { body })).status, `${method} ${path}`).toBe(401);
      const res = await client.call(method, path, { body, cookie: chefCookie });
      expect(res.status, `${method} ${path}`).toBe(403);
    }
    expect((await conn.client.query('select * from menu_options order by id')).rows).toEqual(
      before.rows,
    );
    expect((await conn.client.query('select * from menu_item_option_groups')).rows).toEqual([]);
  });

  it('refuses a write sent from another site (CSRF)', async () => {
    const { chicken } = await proteinAndSides();
    const res = await client.call('PATCH', `/admin/options/${chicken.id}`, {
      cookie: adminCookie,
      origin: 'https://evil.example',
      body: { priceKobo: 1 },
    });
    expect(res.status).toBe(403);
  });
});

describe('option groups', () => {
  it('creates a group with its rule, lists it and audits it', async () => {
    const group = await newGroup({ label: 'Protein', min: 1, max: 1 });

    expect(group).toEqual({
      id: expect.any(String),
      slug: 'protein',
      label: 'Protein',
      min: 1,
      max: 1,
      archived: false,
      options: [],
      menuItemIds: [],
    });
    const list = (await (await call('GET', '/admin/option-groups')).json()) as { groups: Group[] };
    expect(list.groups).toEqual([group]);
    expect(await auditActions(group.id)).toEqual([
      { action: 'option_group.created', actor_id: admin.id },
    ]);
  });

  it('defaults to optional with no limit', async () => {
    expect(await newGroup({ label: 'Sides' })).toMatchObject({ min: 0, max: null });
  });

  it.each([
    ['max below min', { label: 'Protein', min: 2, max: 1 }],
    ['max of 0', { label: 'Protein', max: 0 }],
    ['a negative min', { label: 'Protein', min: -1 }],
    ['no label', { label: '  ' }],
    ['an unknown field', { label: 'Protein', priceKobo: 1 }],
  ])('refuses %s and stores nothing', async (_label, body) => {
    const res = await call('POST', '/admin/option-groups', body);
    expect(res.status).toBe(422);
    expect((await errorOf(res)).code).toBe('VALIDATION_ERROR');
    expect((await conn.client.query('select 1 from option_groups')).rowCount).toBe(0);
  });

  it('refuses a taken slug with CONFLICT', async () => {
    await newGroup({ label: 'Protein' });
    const res = await call('POST', '/admin/option-groups', { label: 'Protein' });
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toMatchObject({ code: 'CONFLICT', field: 'label' });
  });

  it('edits the label and rule; a min above the stored max is refused', async () => {
    const group = await newGroup({ label: 'Protein', min: 1, max: 1 });

    const bad = await call('PATCH', `/admin/option-groups/${group.id}`, { min: 2 });
    expect(bad.status).toBe(422);
    expect(await errorOf(bad)).toMatchObject({ code: 'VALIDATION_ERROR', field: 'max' });

    const res = await call('PATCH', `/admin/option-groups/${group.id}`, {
      label: 'Choose your protein',
      max: 2,
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { group: Group }).group).toMatchObject({
      slug: 'protein',
      label: 'Choose your protein',
      min: 1,
      max: 2,
    });
    // max: null lifts the limit.
    const lifted = await call('PATCH', `/admin/option-groups/${group.id}`, { max: null });
    expect(((await lifted.json()) as { group: Group }).group.max).toBeNull();
    expect((await auditActions(group.id)).map((a) => a.action)).toEqual([
      'option_group.created',
      'option_group.updated',
      'option_group.updated',
    ]);
  });

  it('answers 404 for an unknown group', async () => {
    const res = await call('PATCH', `/admin/option-groups/${ID.unknown}`, { label: 'X' });
    expect(res.status).toBe(404);
  });

  it('archiving a group takes it off every dish (not required any more); restoring brings it back', async () => {
    const { protein, chicken } = await proteinAndSides();
    expect((await attach(ID.jollof, [protein.id])).status).toBe(200);
    await expect(quoteJollof()).rejects.toMatchObject({ code: 'OPTIONS_INVALID' });

    const res = await call('POST', `/admin/option-groups/${protein.id}/archive`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { group: Group }).group.archived).toBe(true);
    expect((await publicItem(ID.jollof)).optionGroups).toEqual([]);
    expect((await quoteJollof()).lines[0]!.unitPriceKobo).toBe(250000);

    // Twice is fine and records nothing new.
    expect((await call('POST', `/admin/option-groups/${protein.id}/archive`)).status).toBe(200);
    await call('POST', `/admin/option-groups/${protein.id}/restore`);
    expect((await publicItem(ID.jollof)).optionGroups.map((g) => g.slug)).toEqual(['protein']);
    expect((await quoteJollof([chicken.id])).lines[0]!.unitPriceKobo).toBe(250000);
    expect((await auditActions(protein.id)).map((a) => a.action)).toEqual([
      'option_group.created',
      'option_group.archived',
      'option_group.restored',
    ]);
  });
});

describe('options', () => {
  it('adds options in integer kobo, in their sort order, and audits them', async () => {
    const { protein, chicken, turkey } = await proteinAndSides();

    expect(turkey).toEqual({
      id: expect.any(String),
      slug: 'turkey',
      name: 'Turkey',
      priceKobo: 50000,
      sortOrder: 1,
      soldOutToday: false,
      archived: false,
    });
    const stored = await conn.client.query<{ price_kobo: string }>(
      'select price_kobo from menu_options where id = $1',
      [turkey.id],
    );
    expect(stored.rows[0]!.price_kobo).toBe('50000');
    const list = (await (await call('GET', '/admin/option-groups')).json()) as { groups: Group[] };
    expect(list.groups.find((g) => g.id === protein.id)!.options.map((o) => o.id)).toEqual([
      chicken.id,
      turkey.id,
    ]);
    expect(await auditActions(turkey.id)).toEqual([
      { action: 'menu_option.created', actor_id: admin.id },
    ]);
  });

  it.each([
    ['a fraction of a kobo', 150000.5],
    ['a string', '50000'],
    ['a negative number', -1],
    ['more than MAX_KOBO', MAX_KOBO + 1],
  ])('refuses a price that is %s and changes nothing', async (_label, priceKobo) => {
    const { protein, turkey } = await proteinAndSides();

    const added = await call('POST', `/admin/option-groups/${protein.id}/options`, {
      name: 'Fish',
      priceKobo,
    });
    const edited = await call('PATCH', `/admin/options/${turkey.id}`, { priceKobo });

    expect([added.status, edited.status]).toEqual([422, 422]);
    const rows = await conn.client.query<{ name: string; price_kobo: string }>(
      'select name, price_kobo from menu_options where group_id = $1 order by name',
      [protein.id],
    );
    expect(rows.rows).toEqual([
      { name: 'Chicken', price_kobo: '0' },
      { name: 'Turkey', price_kobo: '50000' },
    ]);
  });

  it('refuses the same name twice in a group, but not across groups', async () => {
    const { protein, sides } = await proteinAndSides();
    const twice = await call('POST', `/admin/option-groups/${protein.id}/options`, {
      name: 'Turkey',
      priceKobo: 0,
    });
    expect(twice.status).toBe(409);
    expect(await errorOf(twice)).toMatchObject({ code: 'CONFLICT', field: 'name' });
    await newOption(sides.id, { name: 'Turkey', priceKobo: 0 });
  });

  it('refuses a new option in an archived group, or in an unknown one', async () => {
    const { protein } = await proteinAndSides();
    await call('POST', `/admin/option-groups/${protein.id}/archive`);

    const archived = await call('POST', `/admin/option-groups/${protein.id}/options`, {
      name: 'Fish',
      priceKobo: 0,
    });
    const unknown = await call('POST', `/admin/option-groups/${ID.unknown}/options`, {
      name: 'Fish',
      priceKobo: 0,
    });
    expect(archived.status).toBe(409);
    expect(unknown.status).toBe(404);
  });

  it('a new price is what the next quote charges; the change is audited before and after', async () => {
    const { protein, turkey } = await proteinAndSides();
    await attach(ID.jollof, [protein.id]);

    const res = await call('PATCH', `/admin/options/${turkey.id}`, {
      name: 'Turkey wing',
      priceKobo: 80000,
    });

    expect(res.status).toBe(200);
    expect(((await res.json()) as { option: Option }).option).toMatchObject({
      slug: 'turkey',
      name: 'Turkey wing',
      priceKobo: 80000,
    });
    const priced = await quoteJollof([turkey.id]);
    expect(priced.lines[0]!.unitPriceKobo).toBe(250000 + 80000);
    expect(priced.lines[0]!.options).toEqual([
      { id: turkey.id, groupLabel: 'Protein', name: 'Turkey wing', priceKobo: 80000 },
    ]);
    const audit = await conn.client.query<{ before: object; after: object }>(
      `select before, after from audit_log where entity_id = $1 and action = 'menu_option.updated'`,
      [turkey.id],
    );
    expect(audit.rows[0]).toMatchObject({
      before: { name: 'Turkey', priceKobo: 50000 },
      after: { name: 'Turkey wing', priceKobo: 80000 },
    });
  });

  it('sold out for today shows as unavailable and is refused at checkout; clearing restores it', async () => {
    const { protein, turkey } = await proteinAndSides();
    await attach(ID.jollof, [protein.id]);

    const res = await call('PUT', `/admin/options/${turkey.id}/sold-out`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { option: Option }).option.soldOutToday).toBe(true);
    const shown = (await publicItem(ID.jollof)).optionGroups[0]!.options;
    expect(shown).toEqual([
      { id: expect.any(String), name: 'Chicken', priceKobo: 0, available: true },
      { id: turkey.id, name: 'Turkey', priceKobo: 50000, available: false },
    ]);

    await call('DELETE', `/admin/options/${turkey.id}/sold-out`);
    expect((await publicItem(ID.jollof)).optionGroups[0]!.options[1]!.available).toBe(true);
    expect((await auditActions(turkey.id)).map((a) => a.action)).toEqual([
      'menu_option.created',
      'menu_option.sold_out',
      'menu_option.sold_out_cleared',
    ]);
  });

  it('an archived option leaves the menu and is refused at checkout; restoring brings it back', async () => {
    const { protein, turkey } = await proteinAndSides();
    await attach(ID.jollof, [protein.id]);

    const res = await call('POST', `/admin/options/${turkey.id}/archive`);

    expect(((await res.json()) as { option: Option }).option.archived).toBe(true);
    const names = (await publicItem(ID.jollof)).optionGroups[0]!.options.map((o) => o.name);
    expect(names).toEqual(['Chicken']);
    await expect(quoteJollof([turkey.id])).rejects.toMatchObject({ code: 'OPTIONS_INVALID' });

    await call('POST', `/admin/options/${turkey.id}/restore`);
    expect((await quoteJollof([turkey.id])).lines[0]!.unitPriceKobo).toBe(300000);
  });

  it('answers 404 for an unknown option', async () => {
    expect((await call('PUT', `/admin/options/${ID.unknown}/sold-out`)).status).toBe(404);
  });
});

describe('attaching groups to a dish', () => {
  it('sets the dish’s groups in the order given; checkout then requires the protein', async () => {
    const { protein, sides, chicken, dodo } = await proteinAndSides();

    const res = await attach(ID.jollof, [sides.id, protein.id]);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ menuItemId: ID.jollof, groupIds: [sides.id, protein.id] });
    expect((await publicItem(ID.jollof)).optionGroups.map((g) => g.slug)).toEqual([
      'sides',
      'protein',
    ]);
    expect((await publicItem(ID.suya)).optionGroups).toEqual([]);
    await expect(quoteJollof()).rejects.toMatchObject({ code: 'OPTIONS_INVALID' });
    expect((await quoteJollof([chicken.id, dodo.id])).lines[0]!.unitPriceKobo).toBe(300000);
    const list = (await (await call('GET', '/admin/option-groups')).json()) as { groups: Group[] };
    expect(list.groups.find((g) => g.id === protein.id)!.menuItemIds).toEqual([ID.jollof]);
  });

  it('replaces the whole list each time; an empty list takes every group off', async () => {
    const { protein, sides } = await proteinAndSides();
    const mark = await auditMark();
    await attach(ID.jollof, [protein.id, sides.id]);

    await attach(ID.jollof, [protein.id]);
    expect((await publicItem(ID.jollof)).optionGroups.map((g) => g.slug)).toEqual(['protein']);

    await attach(ID.jollof, []);
    expect((await publicItem(ID.jollof)).optionGroups).toEqual([]);
    expect((await quoteJollof()).lines[0]!.unitPriceKobo).toBe(250000);

    expect(await dishGroupAudits(mark)).toEqual([
      { before: { groupIds: [] }, after: { groupIds: [protein.id, sides.id] } },
      { before: { groupIds: [protein.id, sides.id] }, after: { groupIds: [protein.id] } },
      { before: { groupIds: [protein.id] }, after: { groupIds: [] } },
    ]);
  });

  it('setting the same list again records nothing', async () => {
    const { protein } = await proteinAndSides();
    const mark = await auditMark();
    await attach(ID.jollof, [protein.id]);
    await attach(ID.jollof, [protein.id]);
    expect(await dishGroupAudits(mark)).toHaveLength(1);
  });

  it('refuses an unknown group, an archived group, a repeated group or an unknown dish', async () => {
    const { protein, sides } = await proteinAndSides();
    await call('POST', `/admin/option-groups/${sides.id}/archive`);

    const unknownGroup = await attach(ID.jollof, [protein.id, ID.unknown]);
    const archived = await attach(ID.jollof, [protein.id, sides.id]);
    const repeated = await attach(ID.jollof, [protein.id, protein.id]);
    const unknownDish = await attach(ID.unknown, [protein.id]);

    expect(unknownGroup.status).toBe(404);
    expect(await errorOf(unknownGroup)).toMatchObject({ code: 'NOT_FOUND', field: 'groupIds' });
    expect(archived.status).toBe(409);
    expect(await errorOf(archived)).toMatchObject({ code: 'CONFLICT', field: 'groupIds' });
    expect(repeated.status).toBe(422);
    expect(unknownDish.status).toBe(404);
    expect((await conn.client.query('select 1 from menu_item_option_groups')).rowCount).toBe(0);
  });
});

describe('guards against a dish nobody can order', () => {
  it('refuses to attach a required group with no options', async () => {
    const empty = await newGroup({ label: 'Protein', min: 1, max: 1 });

    const res = await attach(ID.jollof, [empty.id]);

    expect(res.status).toBe(409);
    expect(await errorOf(res)).toMatchObject({ code: 'CONFLICT', field: 'groupIds' });
    expect((await publicItem(ID.jollof)).optionGroups).toEqual([]);

    // Archived options don't count either; an optional group with none is fine.
    const fish = await newOption(empty.id, { name: 'Fish', priceKobo: 0 });
    await call('POST', `/admin/options/${fish.id}/archive`);
    expect((await attach(ID.jollof, [empty.id])).status).toBe(409);
    const sides = await newGroup({ label: 'Sides' });
    expect((await attach(ID.jollof, [sides.id])).status).toBe(200);
  });

  it('a group needing 2 picks with one option can be attached: the dish is on sale, 2× fills it', async () => {
    const two = await newGroup({ label: 'Protein', min: 2, max: 2 });
    const chicken = await newOption(two.id, { name: 'Chicken', priceKobo: 0 });

    expect((await attach(ID.jollof, [two.id])).status).toBe(200);

    const menu = (await (await client.call('GET', '/menu')).json()) as {
      categories: { items: { id: string; soldOutToday: boolean }[] }[];
    };
    const jollof = menu.categories.flatMap((c) => c.items).find((i) => i.id === ID.jollof)!;
    expect(jollof.soldOutToday).toBe(false);
    expect((await quoteJollof([chicken.id, chicken.id])).lines[0]!.options).toHaveLength(2);
  });

  it('refuses to make a group with no options required, and changes nothing', async () => {
    const empty = await newGroup({ label: 'Protein' });

    const res = await call('PATCH', `/admin/option-groups/${empty.id}`, { min: 1 });

    expect(res.status).toBe(409);
    expect(await errorOf(res)).toMatchObject({ code: 'CONFLICT', field: 'min' });
    const stored = await conn.client.query('select min_picks from option_groups where id = $1', [
      empty.id,
    ]);
    expect(stored.rows[0]).toEqual({ min_picks: 0 });
  });

  it('allows a min above the number of options, since picks can repeat', async () => {
    const { protein } = await proteinAndSides(); // Chicken and Turkey

    const res = await call('PATCH', `/admin/option-groups/${protein.id}`, { min: 3, max: 3 });

    expect(res.status).toBe(200);
  });

  it('refuses a min above 10, the most picks one plate can carry', async () => {
    expect((await call('POST', '/admin/option-groups', { label: 'Lots', min: 11 })).status).toBe(
      422,
    );
    const { protein } = await proteinAndSides();
    const res = await call('PATCH', `/admin/option-groups/${protein.id}`, { min: 11, max: 11 });
    expect(res.status).toBe(422);
  });

  it('refuses to archive the last option of a required group on a dish, and changes nothing', async () => {
    const { protein, chicken, turkey } = await proteinAndSides();
    await attach(ID.jollof, [protein.id]);
    expect((await call('POST', `/admin/options/${turkey.id}/archive`)).status).toBe(200);
    const mark = await auditMark();

    const res = await call('POST', `/admin/options/${chicken.id}/archive`);

    expect(res.status).toBe(409);
    expect((await errorOf(res)).code).toBe('CONFLICT');
    const names = (await publicItem(ID.jollof)).optionGroups[0]!.options.map((o) => o.name);
    expect(names).toEqual(['Chicken']);
    const audits = await conn.client.query('select 1 from audit_log where id > $1', [mark]);
    expect(audits.rowCount).toBe(0);
  });

  it('allows archiving the last option when no dish needs it', async () => {
    // A required group on no dish.
    const { protein, chicken, turkey, sides, dodo } = await proteinAndSides();
    await call('POST', `/admin/options/${turkey.id}/archive`);
    expect((await call('POST', `/admin/options/${chicken.id}/archive`)).status).toBe(200);

    // An optional group on a dish.
    await attach(ID.jollof, [sides.id]);
    expect((await call('POST', `/admin/options/${dodo.id}/archive`)).status).toBe(200);

    // A required group that is itself archived.
    await call('POST', `/admin/options/${chicken.id}/restore`);
    await attach(ID.jollof, [protein.id]);
    await call('POST', `/admin/option-groups/${protein.id}/archive`);
    expect((await call('POST', `/admin/options/${chicken.id}/archive`)).status).toBe(200);
  });

  it('two admins archiving the last two options at once: one is refused', async () => {
    const { protein, chicken, turkey } = await proteinAndSides();
    await attach(ID.jollof, [protein.id]);

    const answers = await Promise.all([
      call('POST', `/admin/options/${chicken.id}/archive`),
      call('POST', `/admin/options/${turkey.id}/archive`),
    ]);

    expect(answers.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await publicItem(ID.jollof)).optionGroups[0]!.options).toHaveLength(1);
  });

  it('refuses to restore a required group with no options onto its dishes', async () => {
    const { protein, chicken, turkey } = await proteinAndSides();
    await attach(ID.jollof, [protein.id]);
    await call('POST', `/admin/option-groups/${protein.id}/archive`);
    await call('POST', `/admin/options/${chicken.id}/archive`);
    await call('POST', `/admin/options/${turkey.id}/archive`);

    const res = await call('POST', `/admin/option-groups/${protein.id}/restore`);

    expect(res.status).toBe(409);
    expect((await errorOf(res)).code).toBe('CONFLICT');
    expect((await publicItem(ID.jollof)).optionGroups).toEqual([]);

    await call('POST', `/admin/options/${chicken.id}/restore`);
    expect((await call('POST', `/admin/option-groups/${protein.id}/restore`)).status).toBe(200);
    expect((await publicItem(ID.jollof)).optionGroups.map((g) => g.slug)).toEqual(['protein']);
  });
});

describe('small admin rules', () => {
  it('a PATCH that changes nothing records no audit row', async () => {
    const { protein, turkey } = await proteinAndSides();
    const mark = await auditMark();

    expect((await call('PATCH', `/admin/options/${turkey.id}`, { priceKobo: 50000 })).status).toBe(
      200,
    );
    expect(
      (await call('PATCH', `/admin/option-groups/${protein.id}`, { label: 'Protein' })).status,
    ).toBe(200);

    const rows = await conn.client.query('select 1 from audit_log where id > $1', [mark]);
    expect(rows.rowCount).toBe(0);
  });

  it('refuses renaming an option to a name another option in the group has', async () => {
    const { turkey, sides } = await proteinAndSides();

    const res = await call('PATCH', `/admin/options/${turkey.id}`, { name: ' chicken ' });

    expect(res.status).toBe(409);
    expect(await errorOf(res)).toMatchObject({ code: 'CONFLICT', field: 'name' });
    // The same name in another group is fine.
    await newOption(sides.id, { name: 'Chicken', priceKobo: 0 });
  });

  it('re-adding an archived option’s name says to restore it', async () => {
    const { protein, turkey } = await proteinAndSides();
    await call('POST', `/admin/options/${turkey.id}/archive`);

    const res = await call('POST', `/admin/option-groups/${protein.id}/options`, {
      name: 'Turkey',
      priceKobo: 60000,
    });

    expect(res.status).toBe(409);
    const error = (await res.json()) as { error: { field: string; message: string } };
    expect(error.error.field).toBe('name');
    expect(error.error.message).toMatch(/archived.*restore/i);
  });

  it('re-adding an archived group’s label says to restore it', async () => {
    const { sides } = await proteinAndSides();
    await call('POST', `/admin/option-groups/${sides.id}/archive`);

    const res = await call('POST', '/admin/option-groups', { label: 'Sides' });

    expect(res.status).toBe(409);
    const error = (await res.json()) as { error: { field: string; message: string } };
    expect(error.error.field).toBe('label');
    expect(error.error.message).toMatch(/archived.*restore/i);
  });
});
