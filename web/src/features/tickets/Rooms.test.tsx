import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-react';
import { Review } from '../../../review/Review';

test('participants require explicit addition and Stop cancels a pending turn', async () => {
  const view = await render(<Review />);
  await page.getByRole('button', { name: '+ New room' }).click();
  const picker = page.getByRole('dialog');
  await picker.getByRole('textbox', { name: 'Room name' }).fill('  Service hours  ');
  const create = picker.getByRole('button', { name: 'Create room' });
  const search = picker.getByRole('combobox', { name: 'Add participants' });
  const add = picker.getByRole('button', { name: 'Add', exact: true });
  await expect.element(create).toBeDisabled();
  await search.fill('forecast');
  await picker.getByRole('option', { name: /Weather/ }).click();
  await expect.element(create).toBeDisabled();
  await add.click();
  await expect.element(picker.getByText('Invited · 1')).toBeVisible();
  await picker.getByRole('button', { name: 'Remove Weather' }).click();
  await expect.element(create).toBeDisabled();
  await search.fill('post');
  await picker.getByRole('option', { name: /Postman/ }).click();
  await add.click();
  await create.click();
  await expect.element(page.getByRole('heading', { name: 'Service hours' })).toBeVisible();
  await expect.element(page.getByText('Dedicated moderator · Discussion only')).toBeVisible();
  const send = page.getByRole('button', { name: 'Send message' });
  const composer = page.getByRole('textbox', { name: 'Message the room' });
  await composer.fill('   ');
  await expect.element(send).toBeDisabled();
  await page.getByRole('button', { name: 'D0 · Draft only' }).click();
  await expect.element(composer).toHaveFocus();
  await send.click();
  await expect
    .element(page.getByRole('status'))
    .toHaveTextContent('Moderator is choosing the next speaker…');
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect.element(page.getByRole('status')).toHaveTextContent('Stopped by owner');
  const posts = page.getByRole('log').element().querySelectorAll('article p');
  expect(Array.from(posts, (post) => post.textContent)).toEqual([
    'Draft a one-sentence collection email using dispatch note D0. Keep it here.',
  ]);
  await view.unmount();
});
