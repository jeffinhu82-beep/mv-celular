import { readFile } from 'node:fs/promises';
import { DAV_DISCLAIMER } from '@loja/shared';
import { expect, test } from '@playwright/test';
import { login } from './helpers.ts';

const PAF_FIELDS = { ncm: '39269090', cfop: '5102', unit: 'UN', goodsOrigin: 0, csosn: '102', ippt: 'T', icmsCst: '00', icmsRateBps: 1700, ibsCbsCst: '000', ibsCbsClass: '000001', ibsStateRateBps: 10, ibsCityRateBps: 0 };

function recordsOf(xml: string): string[] {
  const content = /<!\[CDATA\[([^\]]*)\]\]>/.exec(xml)![1]!;
  return Buffer.from(content, 'base64').toString('latin1').split('\r\n').filter(Boolean);
}

test('DAV: o orçamento sai como DAV com o aviso, a baixa pede motivo e o Arquivo III traz o DAV baixado', async ({ page }) => {
  await login(page, 'carlos@loja.test');
  const created = await page.request.post('/api/products', { data: { type: 'product', name: 'Capa DAV E2E', priceCents: 3500, costCents: 1000, initialStock: 5, ...PAF_FIELDS } });
  expect(created.ok(), await created.text()).toBe(true);
  const product = (await created.json()) as { id: string; name: string };
  const quoted = await page.request.post('/api/quotes', { data: { items: [{ productId: product.id, name: product.name, qty: 2, unitPriceCents: 3500 }] } });
  expect(quoted.ok(), await quoted.text()).toBe(true);
  const quote = (await quoted.json()) as { id: string; dav: { number: string } };
  expect(quote.dav.number).toMatch(/^\d{10}$/);

  await page.goto(`/vendas/${quote.id}`);
  await expect(page.getByText(`${quote.dav.number} · Em aberto`)).toBeVisible();
  await page.getByRole('button', { name: 'Imprimir' }).click();
  const preview = page.getByRole('dialog');
  await expect(preview.getByText(`DAV nº ${quote.dav.number}`)).toBeVisible();
  await expect(preview.getByText(DAV_DISCLAIMER)).toBeVisible();
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'Cancelar orçamento' }).click();
  const confirm = page.getByRole('dialog', { name: /Cancelar orçamento/ });
  await expect(confirm.getByText(`o DAV ${quote.dav.number} é baixado com o motivo`)).toBeVisible();
  await confirm.getByRole('button', { name: 'Cancelar orçamento' }).click();
  await expect(confirm.getByText('Informe o motivo')).toBeVisible();
  await confirm.getByLabel('Motivo').fill('Cliente desistiu no ensaio');
  await confirm.getByRole('button', { name: 'Cancelar orçamento' }).click();
  await expect(confirm).toBeHidden();
  await expect(page.getByText(`${quote.dav.number} · Baixado (Cliente desistiu no ensaio)`)).toBeVisible();

  await page.getByRole('link', { name: 'MENU FISCAL' }).click();
  await expect(page.getByRole('heading', { name: 'Controle dos DAV' })).toBeVisible();
  await page.getByLabel('Situação').selectOption('closed');
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Gerar arquivo dos DAV' }).click()]);
  expect(download.suggestedFilename()).toBe('controle-dos-dav-baixados-inicio-a-hoje.xml');
  const records = recordsOf((await readFile((await download.path())!)).toString('utf8'));
  expect(records.slice(0, 3).map((line) => line.slice(0, 2))).toEqual(['D1', 'D2', 'D3']);
  const d4 = records.filter((line) => line.startsWith('D4'));
  expect(d4.every((line) => line.slice(169, 170) === 'B')).toBe(true);
  expect(d4.some((line) => line.slice(2, 15).trim() === quote.dav.number)).toBe(true);
  expect(records.filter((line) => line.startsWith('D5') && line.slice(2, 15).trim() === quote.dav.number)).toHaveLength(1);
  await page.screenshot({ path: test.info().outputPath('menu-fiscal-dav.png'), fullPage: true });
});
