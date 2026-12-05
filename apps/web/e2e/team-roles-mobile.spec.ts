import { expect, test } from '@playwright/test';
import { login } from './helpers.ts';

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

test('no celular, perfis e permissões editam um perfil por vez sem rolagem lateral', async ({ page }) => {
  await login(page, 'carlos@loja.test');
  await page.goto('/equipe');
  await page.getByRole('tab', { name: 'Perfis e permissões' }).click();

  const picker = page.getByLabel('Perfil para editar');
  await expect(picker).toBeVisible();
  await expect(page.getByRole('table')).toHaveCount(0);

  await page.getByRole('button', { name: 'Novo perfil' }).click();
  const dialog = page.getByRole('dialog', { name: 'Novo perfil' });
  await dialog.getByLabel('Nome').fill('Vendedor E2E');
  await dialog.getByRole('button', { name: 'Criar' }).click();
  await expect(dialog).toBeHidden();
  await expect(picker.locator('option:checked')).toHaveText('Vendedor E2E · 0 usuários');

  const permission = page.getByRole('checkbox', { name: 'Mover OS no Kanban — Vendedor E2E' });
  await expect(permission).not.toBeChecked();
  await page.getByText('Mover OS no Kanban', { exact: true }).click();
  await expect(permission).toBeChecked();
  await page.getByLabel('Limite de desconto de Vendedor E2E').fill('12,5');

  const footerSave = page.getByRole('button', { name: 'Salvar', exact: true });
  await expect(page.getByText('Alterações não salvas em Vendedor E2E')).toBeVisible();
  await expect(footerSave).toBeInViewport();
  expect(await page.locator('main').evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  await footerSave.click();
  await expect(page.getByText('Permissões salvas')).toBeVisible();

  await page.reload();
  await page.getByRole('tab', { name: 'Perfis e permissões' }).click();
  await picker.selectOption({ label: 'Vendedor E2E · 0 usuários' });
  await expect(page.getByRole('checkbox', { name: 'Mover OS no Kanban — Vendedor E2E' })).toBeChecked();
  await expect(page.getByLabel('Limite de desconto de Vendedor E2E')).toHaveValue('12,50');

  await page.getByRole('button', { name: 'Excluir perfil Vendedor E2E' }).click();
  await page.getByRole('dialog', { name: 'Excluir o perfil Vendedor E2E?' }).getByRole('button', { name: 'Excluir' }).click();
  await expect(page.getByText('Perfil excluído')).toBeVisible();
  await expect(picker.locator('option', { hasText: 'Vendedor E2E' })).toHaveCount(0);
  await expect(picker.locator('option:checked')).not.toHaveText(/Administrador/);
});
