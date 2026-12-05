function cleanText(value, maxLength) {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

const UNIFORM_TYPES = [
  'Calça garança', 'Culote garança', 'Saia garança', 'Calça caqui', 'Saia caqui', 'Camisa caqui', 'Gala', 'Blusa', 'Calção', 'Suéter',
  'Blusão', 'Casaco', 'Coturno', 'Coturno Cavalaria Masculino', 'Coturno Cavalaria Feminino', 'Tênis preto', 'Sapato masculino', 'Sapato feminino',
  'Bota de cavalaria', 'Boina', 'Mochila preta', 'Camiseta de educação física', 'Abrigo de educação física', 'Abrigo de frio', 'Cinto com fivela', 'Luvas brancas', 'Outros'
];
const UNIFORM_SIZES = ['PP', 'P', 'M', 'G', 'GG', '34', '36', '38', '40', '42', '44', '46', '48', '50', 'Único'];
const BERET_SIZES = ['54', '55', '56', '57', '58', '59', '60'];

function makeOffer(input = {}) {
  const category = cleanText(input.category, 20) || 'book';
  const isUniform = category === 'uniform';
  const isOtherBook = category === 'book-other';
  const offerType = cleanText(input.offerType, 20);
  if (!['book', 'book-other', 'uniform'].includes(category)) return null;

  const givenItemName = cleanText(input.itemName, 100);
  const givenItemType = cleanText(input.itemType, 50);
  const itemType = isUniform
    ? (givenItemType || (UNIFORM_TYPES.includes(givenItemName) ? givenItemName : 'Outros'))
    : '';

  const offer = {
    category,
    ...(isUniform
      ? {
          itemType,
          itemName: itemType === 'Outros' ? givenItemName : itemType,
          description: cleanText(input.description, 500),
          gender: cleanText(input.gender, 20),
          grade: cleanText(input.grade, 30),
          size: cleanText(input.size, 40)
        }
      : isOtherBook
        ? {
            title: cleanText(input.title, 140),
            subject: cleanText(input.subject, 80),
            authors: cleanText(input.authors, 120),
            grade: cleanText(input.grade, 50),
            edition: cleanText(input.edition, 80),
            isbn: cleanText(input.isbn, 30)
          }
        : { bookId: cleanText(input.bookId, 100) }),
    offerType,
    price: cleanText(input.price, 60),
    condition: cleanText(input.condition, 80),
    location: cleanText(input.location, 120),
    parentName: cleanText(input.parentName, 100),
    whatsapp: cleanText(input.whatsapp, 15).replace(/\D/g, ''),
    notes: cleanText(input.notes, 300)
  };

  const allowedTypes = isUniform ? ['Venda', 'Compra', 'Doação'] : ['Venda', 'Troca', 'Doação'];
  const validUniformSize = offer.itemType === 'Boina' ? BERET_SIZES.includes(offer.size) : UNIFORM_SIZES.includes(offer.size);
  if (isUniform && (!UNIFORM_TYPES.includes(offer.itemType) || !offer.itemName || !offer.description || !validUniformSize)) return null;
  if (isUniform && offer.gender && !['Masculino', 'Feminino', 'Unissex'].includes(offer.gender)) return null;
  if (!isUniform && !isOtherBook && !offer.bookId) return null;
  if (isOtherBook && !offer.title) return null;
  if (!allowedTypes.includes(offer.offerType) || !offer.condition || !offer.location || !offer.parentName) return null;
  if (offer.whatsapp.length < 10 || offer.whatsapp.length > 15) return null;
  if (offer.offerType === 'Doação') offer.price = 'Gratuito';
  else if (!offer.price) offer.price = offer.offerType === 'Troca' ? 'A combinar (Troca)' : 'A combinar';
  return offer;
}

module.exports = { makeOffer };
