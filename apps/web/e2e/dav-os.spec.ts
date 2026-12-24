import { DAV_DISCLAIMER, DAV_STATUS_LABELS } from '@loja/shared';
import { expect, test } from '@playwright/test';
import { login } from './helpers.ts';

const PAF_FIELDS = { ncm: '85176277', cfop: '5102', unit: 'UN', goodsOrigin: 0, csosn: '102', ippt: 'T', icmsCst: '00', icmsRateBps: 1700, ibsCbsCst: '000', ibsCbsClass: '000001', ibsStateRateBps: 10, ibsCityRateBps: 0 };

test('DAV da OS: o orçamento da OS vira DAV "ORDEM DE SERVIÇO", a ficha mostra o DAV e a impressão traz o número e o aviso', async ({ page }) => {
  await login(page, 'carlos@loja.test');
  const createdProduct = await page.request.post('/api/products', { data: { type: 'product', name: 'Tela DAV OS E2E', priceCents: 18000, costCents: 9000, initialStock: 3, ...PAF_FIELDS } });
  expect(createdProduct.ok(), await createdProduct.text()).toBe(true);
  const product = (await createdProduct.json()) as { id: string; name: string };
  const createdCustomer = await page.request.post('/api/customers', { data: { name: 'Cliente DAV OS E2E', phone: '11987650099' } });
  expect(createdCustomer.ok(), await createdCustomer.text()).toBe(true);
  const customer = ((await createdCustomer.json()) as { customer: { id: string } }).customer;
  const createdOs = await page.request.post('/api/service-orders', { data: { customerId: customer.id, deviceType: 'Celular', brand: 'Marca Ficticia', model: 'Modelo E2E', reportedIssue: 'Tela quebrada' } });
  expect(createdOs.ok(), await createdOs.text()).toBe(true);
  const os = (await createdOs.json()) as { id: string; number: string };
  const saved = await page.request.put(`/api/service-orders/${os.id}/items`, {
    data: {
      items: [
        { productId: product.id, kind: 'part', name: product.name, qty: 1, unitPriceCents: 18000 },
        { productId: null, kind: 'labor', name: 'Mao de obra E2E', qty: 1, unitPriceCents: 8000 },
      ],
      discountCents: 0,
    },
  });
  expect(saved.ok(), await saved.text()).toBe(true);
  const dav = ((await saved.json()) as { dav: { number: string; title: string } }).dav;
  expect(dav.title).toBe('ORDEM DE SERVIÇO');
  expect(dav.number).toMatch(/^\d{10}$/);

  await page.goto(`/os/${os.id}`);
  const sheet = page.getByRole('dialog', { name: os.number });
  await expect(sheet.getByText(`#DAV ${dav.number}`)).toBeVisible();
  await expect(sheet.getByText(DAV_STATUS_LABELS.open, { exact: true })).toBeVisible();

  await sheet.getByRole('button', { name: 'Imprimir', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Orçamento' }).click();
  const preview = page.getByRole('dialog', { name: `Orçamento · ${os.number}` });
  await expect(preview.getByText('ORDEM DE SERVIÇO', { exact: true })).toBeVisible();
  await expect(preview.getByText(`DAV nº ${dav.number}`)).toBeVisible();
  await expect(preview.getByText(DAV_DISCLAIMER)).toBeVisible();
  await expect(preview.getByText('Sinal pago')).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath('dav-os-impressao.png'), fullPage: true, animations: 'disabled' });
});
