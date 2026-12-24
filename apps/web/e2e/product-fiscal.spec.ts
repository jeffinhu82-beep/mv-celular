import { expect, test, type Locator, type Page } from '@playwright/test';
import { login } from './helpers.ts';

function priceInput(dialog: Locator) {
  return dialog.getByText('Preço de venda', { exact: true }).locator('xpath=..').getByRole('textbox');
}

async function productByName(page: Page, name: string) {
  const response = await page.request.get(`/api/products?q=${encodeURIComponent(name)}`);
  expect(response.ok()).toBe(true);
  const body = (await response.json()) as { items: Record<string, unknown>[] };
  return body.items.find((item) => item.name === name);
}

test('campos fiscais do produto são opcionais, o erro volta ao campo e a origem 0 continua selecionada', async ({ page }) => {
  await login(page, 'carlos@loja.test');
  await page.goto('/produtos');

  await page.getByRole('button', { name: 'Novo produto' }).click();
  let dialog = page.getByRole('dialog', { name: 'Novo produto' });
  await dialog.getByLabel('Nome').fill('Capa E2E sem nota');
  await priceInput(dialog).fill('2990');
  await dialog.getByRole('button', { name: 'Salvar' }).click();
  await expect(dialog).toBeHidden();
  expect(await productByName(page, 'Capa E2E sem nota')).toMatchObject({ gtin: null, ncm: null, cest: null, goodsOrigin: null, csosn: null });

  await page.getByRole('button', { name: 'Novo produto' }).click();
  dialog = page.getByRole('dialog', { name: 'Novo produto' });
  await dialog.getByLabel('Nome').fill('Capa E2E com nota');
  await priceInput(dialog).fill('4990');
  await dialog.getByLabel('NCM').fill('3926.90');
  await dialog.getByLabel('Origem da mercadoria').selectOption('0');
  await dialog.getByLabel('CSOSN').selectOption('102');
  await dialog.getByRole('button', { name: 'Salvar' }).click();
  await expect(dialog.getByText('O NCM tem 8 dígitos')).toBeVisible();
  await dialog.getByLabel('NCM').fill('3926.90.90');
  await dialog.getByRole('button', { name: 'Salvar' }).click();
  await expect(dialog).toBeHidden();
  expect(await productByName(page, 'Capa E2E com nota')).toMatchObject({ ncm: '39269090', goodsOrigin: 0, csosn: '102', gtin: null });

  await page.getByPlaceholder('Nome, SKU ou código de barras').fill('Capa E2E com nota');
  await page.getByRole('button', { name: 'Ações de Capa E2E com nota' }).click();
  await page.getByRole('menuitem', { name: 'Editar' }).click();
  dialog = page.getByRole('dialog', { name: 'Editar produto' });
  await expect(dialog.getByLabel('Origem da mercadoria')).toHaveValue('0');
  await expect(dialog.getByLabel('NCM')).toHaveValue('39269090');
  await expect(dialog.getByLabel('CSOSN')).toHaveValue('102');
});

test.describe('no celular', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test('a seção de nota fiscal cabe na largura sem rolagem lateral', async ({ page }) => {
    await login(page, 'carlos@loja.test');
    await page.goto('/produtos');
    await page.getByRole('button', { name: 'Novo produto' }).click();
    const dialog = page.getByRole('dialog', { name: 'Novo produto' });
    await dialog.getByLabel('CSOSN').selectOption('203');
    await dialog.getByLabel('Origem da mercadoria').selectOption('7');
    await dialog.getByLabel('CSOSN').scrollIntoViewIfNeeded();
    await expect(dialog.getByLabel('CSOSN')).toBeInViewport();
    expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
    const viewport = page.viewportSize()!;
    for (const label of ['CSOSN', 'Origem da mercadoria', 'NCM']) {
      const box = (await dialog.getByLabel(label).boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
    }
    await page.screenshot({ path: test.info().outputPath('produto-nota-fiscal-celular.png') });
  });
});
