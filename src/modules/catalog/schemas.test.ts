import { describe, expect, it } from 'vitest';
import { MAX_KOBO } from '../../shared/money';
import { NewMenuItemBody, MenuItemPatchBody, slugify } from './schemas';

describe('slugify', () => {
  it.each([
    ['Party jollof rice', 'party-jollof-rice'],
    ['Soups & Swallow', 'soups-swallow'],
    ['  Zobo (50cl)  ', 'zobo-50cl'],
    ['Àmàlà & Ewédú', 'amala-ewedu'],
  ])('%s → %s', (name, slug) => {
    expect(slugify(name)).toBe(slug);
  });

  it('gives an empty string when nothing usable is left (the schema then refuses it)', () => {
    expect(slugify('!!!')).toBe('');
  });
});

describe('NewMenuItemBody', () => {
  const valid = {
    categoryId: '3f1c9a52-0d7e-4b7a-9a43-6a1d2c8e5b10',
    name: 'Egusi',
    priceKobo: 300000,
  };

  it('accepts the minimum and fills the defaults', () => {
    expect(NewMenuItemBody.parse(valid)).toMatchObject({
      description: '',
      badge: null,
      image: null,
      sortOrder: 0,
    });
  });

  it.each([1.5, -1, MAX_KOBO + 1, '300000', Number.NaN])('refuses price %s', (priceKobo) => {
    expect(NewMenuItemBody.safeParse({ ...valid, priceKobo }).success).toBe(false);
  });

  it('accepts 0 and MAX_KOBO', () => {
    expect(NewMenuItemBody.safeParse({ ...valid, priceKobo: 0 }).success).toBe(true);
    expect(NewMenuItemBody.safeParse({ ...valid, priceKobo: MAX_KOBO }).success).toBe(true);
  });

  it.each(['Has Caps', 'trailing-', 'a--b', 'emoji-🍚'])('refuses slug %s', (slug) => {
    expect(NewMenuItemBody.safeParse({ ...valid, slug }).success).toBe(false);
  });

  it('refuses a name that makes no slug when no slug is given', () => {
    expect(NewMenuItemBody.safeParse({ ...valid, name: '!!!' }).success).toBe(false);
  });

  it('refuses an http or javascript image URL', () => {
    for (const image of ['http://x.test/a.jpg', 'javascript:alert(1)']) {
      expect(NewMenuItemBody.safeParse({ ...valid, image }).success).toBe(false);
    }
  });

  it('refuses unknown fields such as archivedAt or soldOutOn', () => {
    expect(NewMenuItemBody.safeParse({ ...valid, archivedAt: null }).success).toBe(false);
  });
});

describe('MenuItemPatchBody', () => {
  it('refuses an empty change and a slug change', () => {
    expect(MenuItemPatchBody.safeParse({}).success).toBe(false);
    expect(MenuItemPatchBody.safeParse({ slug: 'new-slug' }).success).toBe(false);
  });

  it('lets badge and image be cleared with null', () => {
    expect(MenuItemPatchBody.parse({ badge: null, image: null })).toEqual({
      badge: null,
      image: null,
    });
  });
});
