import { readFile } from 'node:fs/promises';
import { expect, test, type Download, type Page } from '@playwright/test';
import { login } from './helpers.ts';

const PAF_FIELDS = { ncm: '85176277', unit: 'UN', ippt: 'T', icmsCst: '00', icmsRateBps: 1700, ibsCbsCst: '000', ibsCbsClass: '000001', ibsStateRateBps: 10, ibsCityRateBps: 0 };

interface MenuView {
  incompleteProducts: { total: number; items: { id: string; code: number; name: string }[] };
}

async function menuView(page: Page): Promise<MenuView> {
  const response = await page.request.get('/api/menu-fiscal');
  expect(response.ok()).toBe(true);
  return (await response.json()) as MenuView;
}

async function completeAllBut(page: Page, keepId: string) {
  for (let round = 0; round < 20; round += 1) {
    const pending = (await menuView(page)).incompleteProducts.items.filter((item) => item.id !== keepId);
    if (pending.length === 0) return;
    for (const item of pending) {
      const product = (await (await page.request.get(`/api/products/${item.id}`)).json()) as Record<string, unknown>;
      const saved = await page.request.put(`/api/products/${item.id}`, { data: { ...product, ...PAF_FIELDS } });
      expect(saved.ok(), await saved.text()).toBe(true);
    }
  }
  throw new Error('a tabela de mercadorias não ficou completa');
}

async function save(page: Page, click: () => Promise<void>): Promise<{ download: Download; content: Buffer }> {
  const [download] = await Promise.all([page.waitForEvent('download'), click()]);
  return { download, content: await readFile((await download.path())!) };
}

function recordsOf(xml: string): string[] {
  const content = /<!\[CDATA\[([^\]]*)\]\]>/.exec(xml)![1]!;
  return Buffer.from(content, 'base64').toString('latin1').split('\r\n');
}

test('Menu Fiscal: sem senha extra, baixa os Registros do PAF e o XML das notas pela tela', async ({ page, browser }) => {
  await page.goto('/login');
  await expect(page.getByText('MENU FISCAL INACESSÍVEL NESTA TELA')).toBeVisible();

  await login(page, 'carlos@loja.test');
  const first = (await menuView(page)).incompleteProducts.items[0]!;
  await completeAllBut(page, first.id);

  await page.getByRole('link', { name: 'MENU FISCAL' }).click();
  await expect(page.getByRole('heading', { name: 'Menu Fiscal', level: 1 })).toBeVisible();
  await expect(page.getByText('ERP ENSAIO E2E')).toBeVisible();
  await expect(page.getByText('99.887.766/0001-05')).toBeVisible();
  await expect(page.getByText('Um produto está sem todos os campos da tabela de mercadorias.')).toBeVisible();
  await expect(page.getByText(first.name, { exact: false }).first()).toBeVisible();
  await page.getByRole('button', { name: 'Gerar arquivo', exact: true }).click();
  await expect(page.getByText('Não foi possível gerar o arquivo')).toBeVisible();

  await page.goto('/produtos');
  await page.getByPlaceholder('Nome, SKU ou código de barras').fill(String(first.code));
  await page.getByRole('button', { name: `Ações de ${first.name}` }).click();
  await page.getByRole('menuitem', { name: 'Editar' }).click();
  const dialog = page.getByRole('dialog', { name: 'Editar produto' });
  await expect(dialog.getByText(`Código do produto no PAF e na nota: ${first.code}.`)).toBeVisible();
  await dialog.getByLabel('NCM').fill('85176277');
  await dialog.getByLabel('Unidade').fill('UN');
  await dialog.getByLabel('Produção').selectOption('T');
  await dialog.getByLabel('CST do ICMS').fill('00');
  await dialog.getByLabel('Alíquota do ICMS').fill('17,555');
  await dialog.getByLabel('CST do IBS/CBS').fill('000');
  await dialog.getByLabel('Classificação tributária (cClassTrib)').fill('000001');
  await dialog.getByLabel('Alíquota do IBS estadual').fill('0,1');
  await dialog.getByLabel('Alíquota do IBS municipal').fill('0');
  await dialog.getByRole('button', { name: 'Salvar' }).click();
  await expect(dialog.getByText('Use no máximo duas casas decimais, ex.: 17,00')).toBeVisible();
  await dialog.getByLabel('Alíquota do ICMS').fill('17');
  await dialog.getByRole('button', { name: 'Salvar' }).click();
  await expect(dialog).toBeHidden();
  const saved = (await (await page.request.get(`/api/products/${first.id}`)).json()) as Record<string, unknown>;
  expect(saved).toMatchObject({ ippt: 'T', icmsCst: '00', icmsRateBps: 1700, ibsCbsCst: '000', ibsCbsClass: '000001', ibsStateRateBps: 10, ibsCityRateBps: 0 });

  await page.getByRole('link', { name: 'MENU FISCAL' }).click();
  await expect(page.getByText('sem todos os campos da tabela de mercadorias')).toBeHidden();
  await page.getByRole('radio', { name: 'Estoque parcial' }).click();
  await page.getByLabel('Código ou descrição da mercadoria').fill(String(first.code));
  const partial = await save(page, () => page.getByRole('button', { name: 'Gerar arquivo', exact: true }).click());
  expect(partial.download.suggestedFilename()).toBe('registros-do-paf-inicio-a-hoje.xml');
  const partialRecords = recordsOf(partial.content.toString('utf8'));
  const stock = partialRecords.filter((line) => line.startsWith('E2'));
  expect(stock).toHaveLength(1);
  expect(stock[0]!.slice(2, 16).trim()).toBe(String(first.code));
  const products = partialRecords.filter((line) => line.startsWith('P2'));
  expect(products.length).toBeGreaterThan(1);
  expect(products.every((line) => line.length === 176)).toBe(true);
  expect(products.find((line) => line.slice(2, 16).trim() === String(first.code))!.slice(139, 145)).toBe('001700');

  await page.getByRole('radio', { name: 'Estoque total' }).click();
  await page.getByLabel('De', { exact: true }).first().fill('2026-11-01');
  await page.getByLabel('Até', { exact: true }).first().fill('2026-11-30');
  const total = await save(page, () => page.getByRole('button', { name: 'Gerar arquivo', exact: true }).click());
  expect(total.download.suggestedFilename()).toBe('registros-do-paf-2026-11-01-a-2026-11-30.xml');
  expect(total.content.toString('utf8')).toContain('<menuFiscal xmlns="http://www.sef.sc.gov.br/nfce">');
  expect(recordsOf(total.content.toString('utf8')).filter((line) => line.startsWith('E2')).length).toBeGreaterThan(1);

  await page.getByLabel('Modelo').selectOption('55');
  const notes = await save(page, () => page.getByRole('button', { name: 'Baixar XML' }).click());
  expect(notes.download.suggestedFilename()).toBe('xml-nfe-inicio-a-hoje.zip');
  expect(notes.content.subarray(0, 2).toString('latin1')).toBe('PK');
  await expect(page.getByText('0 arquivos no zip')).toBeVisible();

  const cashierContext = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo' });
  const cashier = await cashierContext.newPage();
  await login(cashier, 'ana');
  const button = cashier.getByRole('link', { name: 'MENU FISCAL' });
  await expect(button).toBeVisible();
  const box = (await button.boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  await button.click();
  const byCashier = await save(cashier, () => cashier.getByRole('button', { name: 'Gerar arquivo', exact: true }).click());
  expect(byCashier.download.suggestedFilename()).toBe('registros-do-paf-inicio-a-hoje.xml');
  expect(await cashier.evaluate(() => document.querySelector('main')!.scrollWidth - document.querySelector('main')!.clientWidth)).toBe(0);
  await cashier.screenshot({ path: test.info().outputPath('menu-fiscal-celular.png'), fullPage: true });
  await cashierContext.close();
  await page.screenshot({ path: test.info().outputPath('menu-fiscal.png'), fullPage: true });
});
