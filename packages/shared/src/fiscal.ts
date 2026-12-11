export const GOODS_ORIGIN_LABELS: Record<number, string> = {
  0: 'Nacional',
  1: 'Estrangeira, importação direta',
  2: 'Estrangeira, comprada no Brasil',
  3: 'Nacional, mais de 40% e até 70% importado',
  4: 'Nacional, processo produtivo básico',
  5: 'Nacional, até 40% importado',
  6: 'Estrangeira, importação direta, sem similar nacional',
  7: 'Estrangeira, comprada no Brasil, sem similar nacional',
  8: 'Nacional, mais de 70% importado',
};

export const GOODS_ORIGIN_CODES = Object.keys(GOODS_ORIGIN_LABELS).map(Number);

export const CSOSN_LABELS: Record<string, string> = {
  '101': 'Tributada com permissão de crédito',
  '102': 'Tributada sem permissão de crédito',
  '103': 'Isenção para faixa de receita bruta',
  '201': 'Com crédito e com ICMS por substituição tributária',
  '202': 'Sem crédito e com ICMS por substituição tributária',
  '203': 'Isenção para faixa de receita e com ICMS por substituição tributária',
  '300': 'Imune',
  '400': 'Não tributada',
  '500': 'ICMS cobrado antes por substituição tributária ou antecipação',
  '900': 'Outros',
};

export const CSOSN_CODES = Object.keys(CSOSN_LABELS);

export function isValidGtin(value: string | null | undefined): boolean {
  if (!value || !/^(\d{8}|\d{12,14})$/.test(value)) return false;
  const digits = [...value].map(Number);
  const checkDigit = digits.pop();
  const sum = digits.reverse().reduce((total, digit, index) => total + digit * (index % 2 === 0 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === checkDigit;
}
