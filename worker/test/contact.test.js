import assert from 'node:assert/strict';
import test from 'node:test';

test('聯絡我們 Flex：沒填的聯絡方式不會出現', async () => {
  const { contactFlex, CONTACT_KEYWORD } = await import('../src/lib/contact.js');
  assert.equal(CONTACT_KEYWORD, '聯絡我們');
  const card = contactFlex({ name: 'X', phone: '02-1234-5678', mapUrl: '', instagramUrl: '', websiteUrl: 'https://a.test' });
  const buttons = card.contents.body.contents[2].contents;
  assert.deepEqual(buttons.map((b) => b.action.uri), ['tel:0212345678', 'https://a.test']);
});
