import { expect, test } from '@playwright/test';
import { login } from './helpers.ts';

interface CategoryRow {
  name: string;
  _count: { products: number };
}

const CSV = [
  'nome;tipo;categoria;preco;estoque_inicial',
  'Película fosca Moto G84;produto;PELICULAS;29,90;4',
  'Caixa de som mini BT;produto;Caixas de som;89,90;2',
  'Caixa de som grande BT;produto;caixas  de som;189,90;1',
  'Suporte veicular sem categoria;produto;;39,90;',
].join('\r\n');

test('importação de CSV liga os produtos às categorias e cria só as que faltam', async ({ page }) => {
  await login(page, 'carlos@loja.test');
  const before = (await (await page.request.get('/api/categories')).json()) as CategoryRow[];
  const filmsBefore = before.find((category) => category.name === 'Películas')!._count.products;

  await page.goto('/produtos');
  await page.getByRole('button', { name: 'Importar CSV' }).click();
  const dialog = page.getByRole('dialog', { name: 'Importar produtos (CSV)' });
  await dialog.locator('input[type=file]').setInputFiles({ name: 'produtos.csv', mimeType: 'text/csv', buffer: Buffer.from(`\uFEFF${CSV}`, 'utf8') });
  await expect(dialog.getByText('4 linhas prontas para importar.')).toBeVisible();
  await expect(dialog.getByText('Esta categoria ainda não existe e vai ser criada:')).toBeVisible();
  await expect(dialog.getByText('Caixas de som', { exact: true })).toBeVisible();

  await dialog.getByRole('button', { name: 'Importar 4 itens' }).click();
  await expect(page.getByText('4 itens importados e 1 categoria criada')).toBeVisible();

  const after = (await (await page.request.get('/api/categories')).json()) as CategoryRow[];
  expect(after.filter((category) => category.name.toLowerCase().replace(/\s+/g, ' ') === 'caixas de som')).toEqual([expect.objectContaining({ name: 'Caixas de som', _count: { products: 2 } })]);
  expect(after.find((category) => category.name === 'Películas')!._count.products).toBe(filmsBefore + 1);
  expect(after).toHaveLength(before.length + 1);
});
