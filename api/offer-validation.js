function cleanText(value, maxLength) {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

function makeOffer(input = {}) {
  const category = cleanText(input.category, 20) || 'book';
  const isUniform = category === 'uniform';
  const offerType = cleanText(input.offerType, 20);
  if (!['book', 'uniform'].includes(category)) return null;

  const offer = {
    category,
    ...(isUniform
      ? {
          itemName: cleanText(input.itemName, 100),
          grade: cleanText(input.grade, 30),
          size: cleanText(input.size, 40)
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
  if (isUniform ? !offer.itemName || !offer.size : !offer.bookId) return null;
  if (!allowedTypes.includes(offer.offerType) || !offer.condition || !offer.location || !offer.parentName) return null;
  if (offer.whatsapp.length < 10 || offer.whatsapp.length > 15) return null;
  if (offer.offerType === 'Doação') offer.price = 'Gratuito';
  else if (!offer.price) offer.price = offer.offerType === 'Troca' ? 'A combinar (Troca)' : 'A combinar';
  return offer;
}

module.exports = { makeOffer };
