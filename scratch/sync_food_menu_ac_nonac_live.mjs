import { runtimeConfig } from '../businessos/platform/cloud/runtimeConfig.js';

const TENANT_ID = 'tenant_h0qc7wf';
const APPLY = process.argv.includes('--apply');

// Helper to build a clean variant object with AC / Non-AC prices
function mkVar(menuId, name, ac, nonAc) {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
  return {
    id: `${menuId}_${slug}`,
    name,
    sellingPrice: nonAc,
    sellingPriceAC: ac,
    sellingPriceNonAC: nonAc,
    availabilityStatus: 'AVAILABLE',
    recipeId: null
  };
}

// Authoritative new Food Menu spec from Anchor_Food_Menu_AC_NonAC_Master_Reference.md
const NEW_FOOD_MENU = [
  // 1. SOUPS
  { matchNames: ['Sopa de Tomate'], itemCode: 'MENU-SOU-001', name: 'Sopa de Tomate', category: 'SOUPS', dietaryType: 'VEG', ac: 250, nonAc: 205, desc: 'With cream & croutons' },
  { matchNames: ['Manchow Soup'], itemCode: 'MENU-SOU-002', name: 'Manchow Soup', category: 'SOUPS', dietaryType: 'NON_VEG', ac: 250, nonAc: 205, variants: [
    { name: 'Vegetables', ac: 250, nonAc: 205 },
    { name: 'Chicken', ac: 275, nonAc: 225 },
    { name: 'Prawns', ac: 305, nonAc: 250 },
    { name: 'Crab', ac: 325, nonAc: 270 }
  ]},
  { matchNames: ['Red Dragon Soup'], itemCode: 'MENU-SOU-003', name: 'Red Dragon Soup', category: 'SOUPS', dietaryType: 'NON_VEG', ac: 250, nonAc: 205, variants: [
    { name: 'Vegetables', ac: 250, nonAc: 205 },
    { name: 'Chicken', ac: 275, nonAc: 225 },
    { name: 'Prawns', ac: 305, nonAc: 250 },
    { name: 'Crab', ac: 325, nonAc: 270 }
  ]},
  { matchNames: ['Achari Caldo Verde'], itemCode: 'MENU-2103', name: 'Achari Caldo Verde', category: 'SOUPS', dietaryType: 'VEG', ac: 250, nonAc: 205, desc: 'With mango pickle oil' },
  { matchNames: ['Pulicat Crab Rasam'], itemCode: 'MENU-7203', name: 'Pulicat Crab Rasam', category: 'SOUPS', dietaryType: 'NON_VEG', ac: 325, nonAc: 270 },
  { matchNames: ['Agri Paaya Soup'], itemCode: 'MENU-5530', name: 'Agri Paaya Soup', category: 'SOUPS', dietaryType: 'NON_VEG', ac: 325, nonAc: 270 },

  // 2. SHARING PLATES - FROM THE GARDEN
  { matchNames: ['Crocante Board'], itemCode: 'MENU-SPG-004', name: 'Crocante Board', category: 'SHARING PLATES - FROM THE GARDEN', dietaryType: 'VEG', ac: 330, nonAc: 270, desc: 'Fried noodles, batatas fritas, assorted poppadums with xec xec dipping sauce, mayonnaise and Portuguese piri piri tomato sauce' },
  { matchNames: ['Gobhi Manchurian'], itemCode: 'MENU-SPG-001', name: 'Gobhi Manchurian', category: 'SHARING PLATES - FROM THE GARDEN', dietaryType: 'VEG', ac: 330, nonAc: 270 },
  { matchNames: ['Dragon Paneer'], itemCode: 'MENU-SPG-002', name: 'Dragon Paneer', category: 'SHARING PLATES - FROM THE GARDEN', dietaryType: 'VEG', ac: 385, nonAc: 315 },
  { matchNames: ['Masala Crispy Corn'], itemCode: 'MENU-SPG-003', name: 'Masala Crispy Corn', category: 'SHARING PLATES - FROM THE GARDEN', dietaryType: 'VEG', ac: 330, nonAc: 270 },
  { matchNames: ['Húmus de Grão-de-Bico', 'Humus de Grao-de-Bico'], itemCode: 'MENU-SPG-005', name: 'Húmus de Grão-de-Bico', category: 'SHARING PLATES - FROM THE GARDEN', dietaryType: 'VEG', ac: 385, nonAc: 315, desc: 'With cebolada, vegetables and fried bread croutes' },

  // 2. SHARING PLATES - FROM THE PASTURE
  { matchNames: ['Chicken Wontons'], itemCode: 'MENU-SPP-004', name: 'Chicken Wontons', category: 'SHARING PLATES - FROM THE PASTURE', dietaryType: 'NON_VEG', ac: 495, nonAc: 405, desc: 'With chilli crisp' },
  { matchNames: ['Kaleji Kali Miri'], itemCode: 'MENU-SPP-002', name: 'Kaleji Kali Miri', category: 'SHARING PLATES - FROM THE PASTURE', dietaryType: 'NON_VEG', ac: 495, nonAc: 405 },
  { matchNames: ['Pulicat Chicken Lollypop', 'Pulicat Chicken Lollypop 65 style!'], itemCode: 'MENU-SPP-003', name: 'Pulicat Chicken Lollypop 65 style!', category: 'SHARING PLATES - FROM THE PASTURE', dietaryType: 'NON_VEG', ac: 495, nonAc: 405 },
  { matchNames: ['Calcutta Chicken Chilli'], itemCode: 'MENU-SPP-005', name: 'Calcutta Chicken Chilli', category: 'SHARING PLATES - FROM THE PASTURE', dietaryType: 'NON_VEG', ac: 495, nonAc: 405 },
  { matchNames: ['Crispy Chicken Tenders'], itemCode: 'MENU-SPP-006', name: 'Crispy Chicken Tenders', category: 'SHARING PLATES - FROM THE PASTURE', dietaryType: 'NON_VEG', ac: 595, nonAc: 490, desc: 'Tossed in hot honey glaze' },
  { matchNames: ['Old Bombay Mutton Kheema'], itemCode: 'MENU-SPP-007', name: 'Old Bombay Mutton Kheema', category: 'SHARING PLATES - FROM THE PASTURE', dietaryType: 'NON_VEG', ac: 770, nonAc: 630 },
  { matchNames: ['Bombil Fry'], itemCode: 'MENU-SPP-008', name: 'Bombil Fry', category: 'SHARING PLATES - FROM THE PASTURE', dietaryType: 'NON_VEG', ac: 440, nonAc: 360, desc: 'With beetroot & curry aioli' },
  { matchNames: ['Kerala Mutton Pepper Varattu'], itemCode: 'MENU-SPP-009', name: 'Kerala Mutton Pepper Varattu', category: 'SHARING PLATES - FROM THE PASTURE', dietaryType: 'NON_VEG', ac: 780, nonAc: 635 },
  { matchNames: ['Chicken Cashew – Vindaloo style', 'Chicken Cashew - Vindaloo style'], itemCode: 'MENU-SPP-010', name: 'Chicken Cashew – Vindaloo style', category: 'SHARING PLATES - FROM THE PASTURE', dietaryType: 'NON_VEG', ac: 595, nonAc: 490 },

  // 2. SHARING PLATES - FROM THE TANDOOR
  { matchNames: ['Tandoori Aloo', 'Kala Tandoori Aloo'], itemCode: 'MENU-SPT-001', name: 'Kala Tandoori Aloo', category: 'SHARING PLATES - FROM THE TANDOOR', dietaryType: 'VEG', ac: 330, nonAc: 270 },
  { matchNames: ['Banjara Broccoli Tikka', 'Aam Kasundi Broccoli Tikka'], itemCode: 'MENU-SPT-002', name: 'Aam Kasundi Broccoli Tikka', category: 'SHARING PLATES - FROM THE TANDOOR', dietaryType: 'VEG', ac: 360, nonAc: 295 },
  { matchNames: ['Paneer Coentros Salsa'], itemCode: 'MENU-SPT-003', name: 'Paneer Coentros Salsa', category: 'SHARING PLATES - FROM THE TANDOOR', dietaryType: 'VEG', ac: 415, nonAc: 340 },
  { matchNames: ['Tandoori Jheenga'], itemCode: 'MENU-SPT-004', name: 'Tandoori Jheenga', category: 'SHARING PLATES - FROM THE TANDOOR', dietaryType: 'NON_VEG', ac: 765, nonAc: 625 },
  { matchNames: ['Classic Chicken Tikka'], itemCode: 'MENU-SPT-005', name: 'Classic Chicken Tikka', category: 'SHARING PLATES - FROM THE TANDOOR', dietaryType: 'NON_VEG', ac: 545, nonAc: 450 },
  { matchNames: ['Anda Tandoori'], itemCode: 'MENU-SPT-008', name: 'Anda Tandoori', category: 'SHARING PLATES - FROM THE TANDOOR', dietaryType: 'NON_VEG', ac: 495, nonAc: 405 },
  { matchNames: ['Chicken Peri Peri Tikka'], itemCode: 'MENU-WFG-004', name: 'Chicken Peri Peri Tikka', category: 'SHARING PLATES - FROM THE TANDOOR', dietaryType: 'NON_VEG', ac: 605, nonAc: 495 },
  { matchNames: ['Tandoori Pomfret'], itemCode: 'MENU-WFG-002', name: 'Tandoori Pomfret', category: 'SHARING PLATES - FROM THE TANDOOR', dietaryType: 'NON_VEG', isMarketPrice: true, ac: null, nonAc: null },
  { matchNames: ['Half Thecha Chicken Tandoori'], itemCode: 'MENU-SPT-009', name: 'Half Thecha Chicken Tandoori', category: 'SHARING PLATES - FROM THE TANDOOR', dietaryType: 'NON_VEG', ac: 650, nonAc: 530 },
  { matchNames: ['Korlai Lamb Chops'], itemCode: 'MENU-SPT-010', name: 'Korlai Lamb Chops', category: 'SHARING PLATES - FROM THE TANDOOR', dietaryType: 'NON_VEG', ac: 750, nonAc: 610 },

  // 2. SHARING PLATES - FROM THE OCEAN
  { matchNames: ['Rawas Koliwada'], itemCode: 'MENU-SPO-001', name: 'Rawas Koliwada', category: 'SHARING PLATES - FROM THE OCEAN', dietaryType: 'NON_VEG', ac: 660, nonAc: 540, desc: 'With Portuguese moira mirem mayonnaise' },
  { matchNames: ['Mangalorean Prawns Ghee Roast'], itemCode: 'MENU-SPO-002', name: 'Mangalorean Prawns Ghee Roast', category: 'SHARING PLATES - FROM THE OCEAN', dietaryType: 'NON_VEG', ac: 715, nonAc: 585 },
  { matchNames: ['Crabs Butter Garlic'], itemCode: 'MENU-SPO-003', name: 'Crabs Butter Garlic', category: 'SHARING PLATES - FROM THE OCEAN', dietaryType: 'NON_VEG', isMarketPrice: true, ac: null, nonAc: null },
  { matchNames: ['Vanjaram Surmai Rawa Fry'], itemCode: 'MENU-SPO-004', name: 'Vanjaram Surmai Rawa Fry', category: 'SHARING PLATES - FROM THE OCEAN', dietaryType: 'NON_VEG', ac: 715, nonAc: 585 },

  // 3. MAINS - OLD CALCUTTA CHINESE
  { matchNames: ['American Chopsuey'], itemCode: 'MENU-OCC-001', name: 'American Chopsuey', category: 'MAINS - OLD CALCUTTA CHINESE', dietaryType: 'NON_VEG', ac: 415, nonAc: 340, variants: [
    { name: 'Vegetables', ac: 415, nonAc: 340 },
    { name: 'Chicken & Egg', ac: 495, nonAc: 405 }
  ]},
  { matchNames: ['Schezwan Gravy'], itemCode: 'MENU-OCC-002', name: 'Schezwan Gravy', category: 'MAINS - OLD CALCUTTA CHINESE', dietaryType: 'NON_VEG', ac: 330, nonAc: 270, variants: [
    { name: 'Veg Balls', ac: 330, nonAc: 270 },
    { name: 'Mushroom', ac: 385, nonAc: 315 },
    { name: 'Chicken', ac: 415, nonAc: 340 },
    { name: 'Paneer', ac: 440, nonAc: 360 },
    { name: 'Prawns', ac: 495, nonAc: 405 }
  ]},
  { matchNames: ['Manchurian Gravy'], itemCode: 'MENU-OCC-003', name: 'Manchurian Gravy', category: 'MAINS - OLD CALCUTTA CHINESE', dietaryType: 'NON_VEG', ac: 330, nonAc: 270, variants: [
    { name: 'Veg Balls', ac: 330, nonAc: 270 },
    { name: 'Mushroom', ac: 385, nonAc: 315 },
    { name: 'Chicken', ac: 415, nonAc: 340 },
    { name: 'Paneer', ac: 440, nonAc: 360 },
    { name: 'Prawns', ac: 495, nonAc: 405 }
  ]},
  { matchNames: ['Hakka Noodles'], itemCode: 'MENU-OCC-004', name: 'Hakka Noodles', category: 'MAINS - OLD CALCUTTA CHINESE', dietaryType: 'NON_VEG', ac: 360, nonAc: 295, variants: [
    { name: 'Vegetables', ac: 360, nonAc: 295 },
    { name: 'Egg', ac: 415, nonAc: 340 },
    { name: 'Chicken & Egg', ac: 440, nonAc: 360 },
    { name: 'Prawns', ac: 495, nonAc: 405 }
  ]},
  { matchNames: ['Fried Rice'], itemCode: 'MENU-OCC-005', name: 'Fried Rice', category: 'MAINS - OLD CALCUTTA CHINESE', dietaryType: 'NON_VEG', ac: 360, nonAc: 295, variants: [
    { name: 'Vegetables', ac: 360, nonAc: 295 },
    { name: 'Egg', ac: 415, nonAc: 340 },
    { name: 'Chicken & Egg', ac: 440, nonAc: 360 },
    { name: 'Prawns', ac: 495, nonAc: 405 }
  ]},
  { matchNames: ['Manchurian Rice'], itemCode: 'MENU-OCC-006', name: 'Manchurian Rice', category: 'MAINS - OLD CALCUTTA CHINESE', dietaryType: 'NON_VEG', ac: 360, nonAc: 295, variants: [
    { name: 'Vegetables', ac: 360, nonAc: 295 },
    { name: 'Egg', ac: 385, nonAc: 315 },
    { name: 'Chicken & Egg', ac: 440, nonAc: 360 },
    { name: 'Prawns', ac: 495, nonAc: 405 }
  ]},
  { matchNames: ['Schezwan Sauce (Add-on)', 'Schezwan Sauce'], itemCode: 'MENU-OCC-007', name: 'Schezwan Sauce (Add-on)', category: 'MAINS - OLD CALCUTTA CHINESE', dietaryType: 'VEG', ac: 110, nonAc: 90, desc: 'Add-on for Hakka Noodles / Fried Rice' },

  // 3. MAINS - INDIAN REGIONAL
  { matchNames: ['Malabari Pomfret Moilee'], itemCode: 'MENU-IRC-001', name: 'Malabari Pomfret Moilee', category: 'MAINS - INDIAN REGIONAL', dietaryType: 'NON_VEG', ac: 715, nonAc: 585 },
  { matchNames: ['Chulivarcha Kombdi Rassa'], itemCode: 'MENU-IRC-002', name: 'Chulivarcha Kombdi Rassa', category: 'MAINS - INDIAN REGIONAL', dietaryType: 'NON_VEG', ac: 605, nonAc: 495 },
  { matchNames: ['Agri Mutton Curry'], itemCode: 'MENU-IRC-003', name: 'Agri Mutton Curry', category: 'MAINS - INDIAN REGIONAL', dietaryType: 'NON_VEG', ac: 825, nonAc: 675 },
  { matchNames: ['Bombay Anda Masala'], itemCode: 'MENU-IRC-007', name: 'Bombay Anda Masala', category: 'MAINS - INDIAN REGIONAL', dietaryType: 'NON_VEG', ac: 450, nonAc: 365 },

  // 3. MAINS - COASTAL CURRIES (All As per catch)
  { matchNames: ['Goan Curry', 'Goan Pomfret Curry'], itemCode: 'MENU-IRC-004', name: 'Goan Pomfret Curry', category: 'MAINS - COASTAL CURRIES', dietaryType: 'NON_VEG', isMarketPrice: true, ac: null, nonAc: null },
  { matchNames: ['Andhra Vepudu', 'Andhra Prawn Vepudu'], itemCode: 'MENU-IRC-005', name: 'Andhra Prawn Vepudu', category: 'MAINS - COASTAL CURRIES', dietaryType: 'NON_VEG', isMarketPrice: true, ac: null, nonAc: null },
  { matchNames: ['Surmai Kolumbu'], itemCode: 'MENU-IRC-008', name: 'Surmai Kolumbu', category: 'MAINS - COASTAL CURRIES', dietaryType: 'NON_VEG', isMarketPrice: true, ac: null, nonAc: null },
  { matchNames: ['Koli Bombil Curry'], itemCode: 'MENU-IRC-009', name: 'Koli Bombil Curry', category: 'MAINS - COASTAL CURRIES', dietaryType: 'NON_VEG', isMarketPrice: true, ac: null, nonAc: null },
  { matchNames: ['Fresh Catch of the Day'], itemCode: 'MENU-IRC-006', name: 'Fresh Catch of the Day', category: 'MAINS - COASTAL CURRIES', dietaryType: 'NON_VEG', isMarketPrice: true, ac: null, nonAc: null },

  // 3. MAINS - TIMELESS FAVOURITES
  { matchNames: ['Aloo Gobhi Matar'], itemCode: 'MENU-TML-001', name: 'Aloo Gobhi Matar', category: 'MAINS - TIMELESS FAVOURITES', dietaryType: 'VEG', ac: 360, nonAc: 295 },
  { matchNames: ['Dahi Bhindi Masala'], itemCode: 'MENU-TML-002', name: 'Dahi Bhindi Masala', category: 'MAINS - TIMELESS FAVOURITES', dietaryType: 'VEG', ac: 360, nonAc: 295 },
  { matchNames: ['Konkani Chana Masala'], itemCode: 'MENU-TML-003', name: 'Konkani Chana Masala', category: 'MAINS - TIMELESS FAVOURITES', dietaryType: 'VEG', ac: 360, nonAc: 295 },
  { matchNames: ['Dhaba Style Paneer Bhurji'], itemCode: 'MENU-TML-004', name: 'Dhaba Style Paneer Bhurji', category: 'MAINS - TIMELESS FAVOURITES', dietaryType: 'VEG', ac: 440, nonAc: 360 },
  { matchNames: ['Paneer Butter Masala'], itemCode: 'MENU-TML-005', name: 'Paneer Butter Masala', category: 'MAINS - TIMELESS FAVOURITES', dietaryType: 'VEG', ac: 495, nonAc: 405 },
  { matchNames: ['Tadka Palak Paneer'], itemCode: 'MENU-TML-006', name: 'Tadka Palak Paneer', category: 'MAINS - TIMELESS FAVOURITES', dietaryType: 'VEG', ac: 495, nonAc: 405 },
  { matchNames: ['Butter Chicken'], itemCode: 'MENU-TML-007', name: 'Butter Chicken', category: 'MAINS - TIMELESS FAVOURITES', dietaryType: 'NON_VEG', ac: 605, nonAc: 495 },
  { matchNames: ['Agri Anda Masala'], itemCode: 'MENU-TML-008', name: 'Agri Anda Masala', category: 'MAINS - TIMELESS FAVOURITES', dietaryType: 'NON_VEG', ac: 440, nonAc: 360 },
  { matchNames: ['Chicken Tikka Masala'], itemCode: 'MENU-TML-009', name: 'Chicken Tikka Masala', category: 'MAINS - TIMELESS FAVOURITES', dietaryType: 'NON_VEG', ac: 605, nonAc: 495 },
  { matchNames: ['Aloo Gosht'], itemCode: 'MENU-TML-010', name: 'Aloo Gosht', category: 'MAINS - TIMELESS FAVOURITES', dietaryType: 'NON_VEG', ac: 715, nonAc: 585 },

  // 4. LENTILS & RICE
  { matchNames: ['Dal Tadka'], itemCode: 'MENU-LAR-001', name: 'Dal Tadka', category: 'LENTILS & RICE', dietaryType: 'VEG', ac: 275, nonAc: 225 },
  { matchNames: ['Dal Makhani'], itemCode: 'MENU-LAR-002', name: 'Dal Makhani', category: 'LENTILS & RICE', dietaryType: 'VEG', ac: 360, nonAc: 295 },
  { matchNames: ['Dal Gosht'], itemCode: 'MENU-LAR-003', name: 'Dal Gosht', category: 'LENTILS & RICE', dietaryType: 'NON_VEG', ac: 715, nonAc: 585 },
  { matchNames: ['Steamed Rice'], itemCode: 'MENU-LAR-004', name: 'Steamed Rice', category: 'LENTILS & RICE', dietaryType: 'VEG', ac: 165, nonAc: 135 },
  { matchNames: ['Ghee Jeera Rice'], itemCode: 'MENU-LAR-005', name: 'Ghee Jeera Rice', category: 'LENTILS & RICE', dietaryType: 'VEG', ac: 215, nonAc: 180 },
  { matchNames: ['Bombay Tawa Biryani'], itemCode: 'MENU-LAR-006', name: 'Bombay Tawa Biryani', category: 'LENTILS & RICE', dietaryType: 'NON_VEG', ac: 495, nonAc: 405, variants: [
    { name: 'Paneer Tikka', ac: 495, nonAc: 405 },
    { name: 'Chicken Tikka', ac: 650, nonAc: 530 }
  ]},
  { matchNames: ['Cocktail Chicken Biryani'], itemCode: 'MENU-LAR-007', name: 'Cocktail Chicken Biryani', category: 'LENTILS & RICE', dietaryType: 'NON_VEG', ac: 825, nonAc: 675, desc: 'With tikka, kaleji & seekh kebab' },

  // 5. BREADS
  { matchNames: ['Tandlachi Bhakri'], itemCode: 'MENU-BRD-007', name: 'Tandlachi Bhakri', category: 'BREADS', dietaryType: 'VEG', ac: 70, nonAc: 60 },
  { matchNames: ['Home-baked Laadi Pav'], itemCode: 'MENU-BRD-002', name: 'Home-baked Laadi Pav', category: 'BREADS', dietaryType: 'VEG', ac: 45, nonAc: 45, desc: '2 pcs' },
  { matchNames: ['Whole Wheat Tandoori Roti'], itemCode: 'MENU-BRD-003', name: 'Whole Wheat Tandoori Roti', category: 'BREADS', dietaryType: 'VEG', ac: 55, nonAc: 45, variants: [
    { name: 'Plain', ac: 55, nonAc: 45 },
    { name: 'Butter', ac: 70, nonAc: 60 }
  ]},
  { matchNames: ['Whole Wheat Lachcha Paratha'], itemCode: 'MENU-BRD-004', name: 'Whole Wheat Lachcha Paratha', category: 'BREADS', dietaryType: 'VEG', ac: 105, nonAc: 90 },
  { matchNames: ['Naan'], itemCode: 'MENU-BRD-005', name: 'Naan', category: 'BREADS', dietaryType: 'VEG', ac: 80, nonAc: 70, variants: [
    { name: 'Plain', ac: 80, nonAc: 70 },
    { name: 'Butter', ac: 90, nonAc: 80 },
    { name: 'Garlic', ac: 105, nonAc: 90 },
    { name: 'Masala', ac: 105, nonAc: 90 }
  ]},

  // 6. DESSERT ARMÁRIO
  { matchNames: ['Alphonso Mango', 'Alphonso Mango Serradura'], itemCode: 'MENU-DES-002', name: 'Alphonso Mango Serradura', category: 'DESSERT ARMÁRIO', dietaryType: 'VEG', ac: 220, nonAc: 180 },
  { matchNames: ['Mawa Gulab Jamun'], itemCode: 'MENU-DES-004', name: 'Mawa Gulab Jamun', category: 'DESSERT ARMÁRIO', dietaryType: 'VEG', ac: 220, nonAc: 180 },
  { matchNames: ['Ice Cream Selection'], itemCode: 'MENU-DES-003', name: 'Ice Cream Selection', category: 'DESSERT ARMÁRIO', dietaryType: 'VEG', ac: 165, nonAc: 135, variants: [
    { name: 'Kalkatta Meetha Paan', ac: 165, nonAc: 135 },
    { name: 'Mishri Gulkand', ac: 165, nonAc: 135 },
    { name: 'Malabar Vanilla', ac: 165, nonAc: 135 },
    { name: 'Caramel Butterscotch', ac: 165, nonAc: 135 },
    { name: 'Strawberry Jam & Almonds', ac: 165, nonAc: 135 },
    { name: 'Masala Peru', ac: 165, nonAc: 135 },
    { name: 'Dry Fruit Overload', ac: 165, nonAc: 135 },
    { name: 'Vanilla Ice Cream', ac: 150, nonAc: 125 }
  ]}
];

async function main() {
  const url = runtimeConfig.getSupabaseUrl();
  const anonKey = runtimeConfig.getAnonKey();
  const auth = await (await fetch(`${url}/functions/v1/pin-login`, {
    method: 'POST',
    headers: { apikey: anonKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: '333333', tenantId: TENANT_ID })
  })).json();
  if (!auth.token) throw new Error('Auth failed: ' + JSON.stringify(auth));

  const headers = { apikey: anonKey, Authorization: `Bearer ${auth.token}`, 'Content-Type': 'application/json' };
  const all = await (await fetch(`${url}/rest/v1/kitchen_menu_items?tenant_id=eq.${TENANT_ID}&select=id,item_code,item_name,category,data`, { headers })).json();
  const food = all.filter(x => !(x.item_code || '').startsWith('RC-BAR-') && x.data?.routing !== 'BAR' && x.data?.productionArea !== 'BAR');

  const usedIds = new Set();
  const toUpdate = [];
  const toCreate = [];

  for (const spec of NEW_FOOD_MENU) {
    let existing = food.find(f => f.item_code === spec.itemCode && !usedIds.has(f.id));
    if (!existing) {
      const namesLower = spec.matchNames.map(n => n.toLowerCase());
      existing = food.find(f => namesLower.includes((f.item_name || '').toLowerCase()) && !usedIds.has(f.id));
    }

    const now = new Date().toISOString();
    const menuId = existing?.id || `menu-item-${spec.itemCode.toLowerCase()}`;
    const baseSellingPrice = spec.isMarketPrice ? 0 : spec.nonAc;
    const builtVars = Array.isArray(spec.variants)
      ? spec.variants.map(v => {
          const prevVar = (existing?.data?.variants || []).find(ev => (ev.name || '').toLowerCase() === v.name.toLowerCase());
          const built = mkVar(menuId, v.name, v.ac, v.nonAc);
          if (prevVar?.recipeId) built.recipeId = prevVar.recipeId;
          return built;
        })
      : [];

    const nextData = {
      ...(existing?.data || {}),
      id: menuId,
      tenantId: TENANT_ID,
      itemCode: existing?.item_code || spec.itemCode,
      itemName: spec.name,
      category: spec.category,
      dietaryType: spec.dietaryType || existing?.data?.dietaryType || 'VEG',
      description: spec.desc !== undefined ? spec.desc : (existing?.data?.description || ''),
      sellingPrice: baseSellingPrice,
      sellingPriceAC: spec.isMarketPrice ? null : spec.ac,
      sellingPriceNonAC: spec.isMarketPrice ? null : spec.nonAc,
      isMarketPrice: Boolean(spec.isMarketPrice),
      hasVariants: builtVars.length > 0,
      variants: builtVars,
      routing: 'KITCHEN_LINE',
      productionArea: 'KITCHEN',
      region: existing?.data?.region || 'Coastal India',
      taxProfile: existing?.data?.taxProfile || 'GST_5',
      portionSize: existing?.data?.portionSize || '1 Portion',
      spicinessLevel: existing?.data?.spicinessLevel || 'MEDIUM',
      lifecycleStatus: 'ACTIVE',
      availabilityStatus: existing?.data?.availabilityStatus || 'AVAILABLE',
      updatedAt: now
    };
    if (!nextData.createdAt) nextData.createdAt = now;

    if (existing) {
      usedIds.add(existing.id);
      toUpdate.push({
        id: existing.id,
        item_code: existing.item_code,
        item_name: spec.name,
        category: spec.category,
        selling_price_ac: spec.isMarketPrice ? null : spec.ac,
        selling_price_non_ac: spec.isMarketPrice ? null : spec.nonAc,
        data: nextData,
        updated_at: now,
        _prevName: existing.item_name
      });
    } else {
      toCreate.push({
        id: menuId,
        tenant_id: TENANT_ID,
        item_code: spec.itemCode,
        item_name: spec.name,
        category: spec.category,
        selling_price_ac: spec.isMarketPrice ? null : spec.ac,
        selling_price_non_ac: spec.isMarketPrice ? null : spec.nonAc,
        data: nextData,
        created_at: now,
        updated_at: now
      });
    }
  }

  // Archive any active food item not matched in NEW_FOOD_MENU
  const toArchive = food.filter(f => !usedIds.has(f.id) && (f.data?.lifecycleStatus || 'ACTIVE') === 'ACTIVE');

  console.log(`=== MIGRATION PLAN (${APPLY ? 'APPLY' : 'DRY-RUN'}) ===`);
  console.log(`Update in-place: ${toUpdate.length}`);
  console.log(`Create new:      ${toCreate.length}`);
  console.log(`Archive absent:  ${toArchive.length}`);
  console.log('\nRenames:', toUpdate.filter(u => u._prevName !== u.item_name).map(u => `${u._prevName} -> ${u.item_name}`).join(' | '));
  console.log('To Create:', toCreate.map(c => `${c.item_code}:${c.item_name} [${c.category}]`).join(', '));
  console.log('To Archive:', toArchive.map(a => `${a.item_code}:${a.item_name}`).join(', '));

  if (!APPLY) return;

  const now = new Date().toISOString();
  for (const u of toUpdate) {
    const { _prevName, id, ...payload } = u;
    const res = await fetch(`${url}/rest/v1/kitchen_menu_items?id=eq.${id}&tenant_id=eq.${TENANT_ID}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify(payload)
    });
    if (!res.ok) throw new Error(`Update failed ${u.item_code}: ${await res.text()}`);
  }
  if (toCreate.length > 0) {
    const res = await fetch(`${url}/rest/v1/kitchen_menu_items`, {
      method: 'POST',
      headers,
      body: JSON.stringify(toCreate)
    });
    if (!res.ok) throw new Error(`Create failed: ${await res.text()}`);
  }
  for (const a of toArchive) {
    const res = await fetch(`${url}/rest/v1/kitchen_menu_items?id=eq.${a.id}&tenant_id=eq.${TENANT_ID}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({
        data: { ...(a.data || {}), lifecycleStatus: 'ARCHIVED', updatedAt: now },
        updated_at: now
      })
    });
    if (!res.ok) throw new Error(`Archive failed ${a.item_code}: ${await res.text()}`);
  }
  console.log('✔ Food menu migration applied to Supabase.');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});

