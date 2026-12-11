import crypto from 'node:crypto';
import { runtimeConfig } from '../businessos/platform/cloud/runtimeConfig.js';

const TENANT_ID = 'tenant_h0qc7wf';
const APPLY = process.argv.includes('--apply');

const SPIRIT_SIZES = [
  { name: '30 ml', ml: 30 },
  { name: '60 ml', ml: 60 },
  { name: '90 ml', ml: 90 },
  { name: '180 ml', ml: 180 },
  { name: '375 ml', ml: 375 },
  { name: '750 ml', ml: 750 }
];

function mkPourVars(menuId, sku, acSeq, nonAcSeq) {
  return SPIRIT_SIZES.map((s, idx) => ({
    id: `${menuId}_${s.ml}ml`,
    name: s.name,
    servingSize: s.ml,
    servingUnit: 'ML',
    sellingPrice: nonAcSeq[idx],
    sellingPriceAC: acSeq[idx],
    sellingPriceNonAC: nonAcSeq[idx],
    linkedInventorySku: sku,
    consumptionMode: 'POUR',
    availabilityStatus: 'AVAILABLE',
    recipeId: null
  }));
}

function mkUnitVars(menuId, sku, specs) {
  return specs.map(sp => {
    const slug = sp.name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
    return {
      id: `${menuId}_${slug}`,
      name: sp.name,
      servingSize: sp.ml || 1,
      servingUnit: sp.ml ? 'ML' : 'PCS',
      sellingPrice: sp.nonAc,
      sellingPriceAC: sp.ac,
      sellingPriceNonAC: sp.nonAc,
      linkedInventorySku: sku,
      consumptionMode: 'UNIT',
      availabilityStatus: 'AVAILABLE',
      recipeId: null
    };
  });
}

// 108 Bar Menu items per Anchor_Bar_Menu_Full_Itemwise_Comparison.md + user confirmations
const BAR_MENU_ITEMS = [
  // 1. COCKTAILS (7) — preserve recipeId
  { code: 'RC-BAR-101', name: 'Seaside Balcony', cat: 'COCKTAILS', mode: 'RECIPE', ac: 545, nonAc: 495, desc: 'SAVOURY · Whisky · Kokum · Fresh Lime' },
  { code: 'RC-BAR-102', name: 'Afternoon Garden', cat: 'COCKTAILS', mode: 'RECIPE', ac: 545, nonAc: 495, desc: 'FLORAL · Mahua · Elderflower' },
  { code: 'RC-BAR-103', name: 'Kitchen Pantry', cat: 'COCKTAILS', mode: 'RECIPE', ac: 545, nonAc: 495, desc: 'HERBS & SPICES · Gin · Mint · Cucumber' },
  { code: 'RC-BAR-104', name: 'Feni Cellar', cat: 'COCKTAILS', mode: 'RECIPE', ac: 545, nonAc: 495, desc: 'REFRESHING · Feni · Lime · Ginger' },
  { code: 'RC-BAR-105', name: 'Orchard', cat: 'COCKTAILS', mode: 'RECIPE', ac: 545, nonAc: 495, desc: 'FRUITY · SPICY · Gin · Honey · Fresh Orange · Lime · Ginger' },
  { code: 'RC-BAR-106', name: 'Courtyard', cat: 'COCKTAILS', mode: 'RECIPE', ac: 545, nonAc: 495, desc: 'SUMMERY · Minty Jamun Vodka · Jamun · Lime' },
  { code: 'RC-BAR-107', name: 'Sunset Terrace', cat: 'COCKTAILS', mode: 'RECIPE', ac: 545, nonAc: 495, desc: 'SUNDOWNER · Vodka · Cranberry · Passion Fruit' },

  // 2. MOCKTAILS (7) — preserve recipeId where bound
  { code: 'RC-BAR-108', name: 'Tropical Grove', cat: 'MOCKTAILS', mode: 'RECIPE', ac: 325, nonAc: 295, desc: 'Pineapple · Orange · Coconut Cream' },
  { code: 'RC-BAR-109', name: 'Virgin Watermelon & Basil Mojito', cat: 'MOCKTAILS', mode: 'RECIPE', ac: 325, nonAc: 295, desc: 'Watermelon · Basil · Lime' },
  { code: 'RC-BAR-110', name: 'Shikanji', cat: 'MOCKTAILS', mode: 'RECIPE', ac: 325, nonAc: 295, desc: 'Fresh Lime · Chaat Masala' },
  { code: 'RC-BAR-111', name: 'Ginger Me (Frozen)', cat: 'MOCKTAILS', mode: 'RECIPE', ac: 325, nonAc: 295, desc: 'Ginger · Honey · Lime' },
  { code: 'RC-BAR-112', name: 'Mango Mastani', cat: 'MOCKTAILS', mode: 'RECIPE', ac: 325, nonAc: 295, desc: 'Mango · Vanilla Ice Cream · Strawberry' },
  { code: 'RC-BAR-113', name: 'Guava Mary', cat: 'MOCKTAILS', mode: 'RECIPE', ac: 325, nonAc: 295, desc: 'Guava · Tabasco · Lime' },
  { code: 'RC-BAR-114', name: 'Fresh Juice', cat: 'MOCKTAILS', mode: 'RECIPE', ac: 165, nonAc: 150, desc: 'Seasonal fresh juice' },

  // 3. BREEZERS (3)
  { code: 'RC-BAR-115', name: 'Breezer Blackberry', cat: 'BREEZERS', mode: 'UNIT', sku: 'BAR0185', unitVars: [{ name: '275 ml', ml: 275, ac: 215, nonAc: 195 }] },
  { code: 'RC-BAR-116', name: 'Breezer Cranberry', cat: 'BREEZERS', mode: 'UNIT', sku: 'BAR0186', unitVars: [{ name: '275 ml', ml: 275, ac: 215, nonAc: 195 }] },
  { code: 'RC-BAR-117', name: 'Breezer Jamaican Passion', cat: 'BREEZERS', mode: 'UNIT', sku: 'BAR0187', unitVars: [{ name: '275 ml', ml: 275, ac: 215, nonAc: 195 }] },

  // 4. BEVERAGES (4)
  { code: 'RC-BAR-118', name: 'Bottled Water', cat: 'BEVERAGES', mode: 'UNIT', sku: 'BAR0191', unitVars: [{ name: 'Regular', ac: 40, nonAc: 35 }] },
  { code: 'RC-BAR-119', name: 'Cold Drink', cat: 'BEVERAGES', mode: 'UNIT', sku: 'BAR0192', unitVars: [{ name: 'Regular', ac: 40, nonAc: 35 }] },
  { code: 'RC-BAR-120', name: 'Soda', cat: 'BEVERAGES', mode: 'UNIT', sku: 'BAR0193', unitVars: [{ name: 'Regular', ac: 40, nonAc: 35 }] },
  { code: 'RC-BAR-165', name: 'Diet Coke', cat: 'BEVERAGES', mode: 'UNIT', sku: 'BAR0207', unitVars: [{ name: 'Regular', ac: 100, nonAc: 100 }] },

  // 5. SINGLE MALT (4)
  { code: 'RC-BAR-121', name: 'Glenfiddich 12 Yr', cat: 'SINGLE MALT', mode: 'POUR', sku: 'BAR0101', acSeq: [280, 550, 1090, 2160, 4300, 8580], nonAcSeq: [260, 500, 990, 1960, 3910, 7800] },
  { code: 'RC-BAR-122', name: 'Glenmorangie 12 Yr', cat: 'SINGLE MALT', mode: 'POUR', sku: 'BAR0102', acSeq: [280, 550, 1090, 2160, 4300, 8580], nonAcSeq: [260, 500, 990, 1960, 3910, 7800] },
  { code: 'RC-BAR-123', name: 'Singleton Glendullan 12 Yr', cat: 'SINGLE MALT', mode: 'POUR', sku: 'BAR0104', acSeq: [270, 520, 1020, 2020, 4020, 8010], nonAcSeq: [240, 470, 920, 1830, 3650, 7280] },
  { code: 'RC-BAR-124', name: 'Amrut Amalgam', cat: 'SINGLE MALT', mode: 'POUR', sku: 'BAR0105', acSeq: [240, 460, 910, 1800, 3590, 7150], nonAcSeq: [220, 420, 830, 1640, 3260, 6500] },

  // 6. BLENDED WHISKY (21) — renamed from BLENDED SCOTCH & IRISH WHISKY
  { code: 'RC-BAR-125', name: 'J.W. Blue Label', cat: 'BLENDED WHISKY', mode: 'POUR', sku: 'BAR0112', acSeq: [1250, 2480, 4950, 9880, 19710, 39325], nonAcSeq: [1140, 2260, 4500, 8980, 17920, 35750] },
  { code: 'RC-BAR-126', name: 'J.W. Gold Label', cat: 'BLENDED WHISKY', mode: 'POUR', sku: 'BAR0115', acSeq: [380, 750, 1490, 2970, 5920, 11800], nonAcSeq: [350, 690, 1360, 2700, 5380, 10725] },
  { code: 'RC-BAR-127', name: 'J.W. Double Black', cat: 'BLENDED WHISKY', mode: 'POUR', sku: 'BAR0114', acSeq: [230, 440, 870, 1720, 3430, 6830], nonAcSeq: [210, 400, 790, 1560, 3110, 6205] },
  { code: 'RC-BAR-128', name: 'J.W. Black Label', cat: 'BLENDED WHISKY', mode: 'POUR', sku: 'BAR0113', acSeq: [180, 350, 690, 1370, 2730, 5435], nonAcSeq: [170, 320, 630, 1250, 2480, 4940] },
  { code: 'RC-BAR-129', name: 'J.W. Red Label', cat: 'BLENDED WHISKY', mode: 'POUR', sku: 'BAR0116', acSeq: [120, 220, 420, 830, 1640, 3255], nonAcSeq: [110, 200, 380, 750, 1490, 2955] },
  { code: 'RC-BAR-130', name: '100 Pipers', cat: 'BLENDED WHISKY', mode: 'POUR', sku: 'BAR0106', acSeq: [140, 260, 510, 1010, 2010, 4005], nonAcSeq: [130, 240, 470, 920, 1830, 3640] },
  { code: 'RC-BAR-131', name: 'Chivas Regal 12 Yr', cat: 'BLENDED WHISKY', mode: 'POUR', sku: 'BAR0111', acSeq: [180, 350, 690, 1370, 2730, 5435], nonAcSeq: [170, 320, 630, 1250, 2480, 4940] },
  { code: 'RC-BAR-132', name: 'Amrut Fusion', cat: 'BLENDED WHISKY', mode: 'POUR', sku: 'BAR0127', acSeq: [260, 510, 1000, 1980, 3950, 7865], nonAcSeq: [240, 460, 910, 1800, 3590, 7150] },
  { code: 'RC-BAR-133', name: 'Macintosh', cat: 'BLENDED WHISKY', mode: 'POUR', sku: 'BAR0140', acSeq: [90, 170, 320, 620, 1220, 2435], nonAcSeq: [80, 150, 290, 560, 1110, 2210] },
  { code: 'RC-BAR-134', name: 'Monkey Shoulder', cat: 'BLENDED WHISKY', mode: 'POUR', sku: 'BAR0122', acSeq: [210, 410, 800, 1590, 3160, 6295], nonAcSeq: [190, 370, 730, 1440, 2870, 5720] },
  { code: 'RC-BAR-135', name: 'Jameson Black Barrel', cat: 'BLENDED WHISKY', mode: 'POUR', sku: 'BAR0118', acSeq: [200, 390, 770, 1520, 3020, 6010], nonAcSeq: [190, 360, 700, 1380, 2740, 5460] },
  { code: 'RC-BAR-136', name: 'Jameson Stout Edition', cat: 'BLENDED WHISKY', mode: 'POUR', sku: 'BAR0119', acSeq: [170, 330, 640, 1260, 2510, 5005], nonAcSeq: [160, 300, 580, 1150, 2280, 4550] },
  { code: 'RC-BAR-137', name: 'Jameson Irish', cat: 'BLENDED WHISKY', mode: 'POUR', sku: 'BAR0120', acSeq: [160, 300, 590, 1160, 2300, 4580], nonAcSeq: [140, 270, 530, 1050, 2090, 4160] },
  { code: 'RC-BAR-138', name: 'Seven Islands Malt', cat: 'BLENDED WHISKY', mode: 'POUR', sku: 'BAR0103', acSeq: [250, 480, 940, 1870, 3730, 7440], nonAcSeq: [230, 440, 860, 1700, 3390, 6760] },
  { code: 'RC-BAR-139', name: 'Royal Ranthambore', cat: 'BLENDED WHISKY', mode: 'POUR', sku: 'BAR0142', acSeq: [140, 260, 510, 1010, 2010, 4005], nonAcSeq: [130, 240, 470, 920, 1830, 3640] },
  { code: 'RC-BAR-140', name: 'Teachers 50', cat: 'BLENDED WHISKY', mode: 'POUR', sku: 'BAR0124', acSeq: [170, 320, 620, 1220, 2430, 4835], nonAcSeq: [150, 290, 560, 1110, 2210, 4395] },
  { code: 'RC-BAR-141', name: 'Teachers Highland', cat: 'BLENDED WHISKY', mode: 'POUR', sku: 'BAR0123', acSeq: [140, 270, 520, 1030, 2050, 4080], nonAcSeq: [130, 250, 480, 940, 1860, 3705] },
  { code: 'RC-BAR-142', name: 'Black Dog Centenary', cat: 'BLENDED WHISKY', mode: 'POUR', sku: 'BAR0110', acSeq: [140, 260, 510, 1010, 2010, 4005], nonAcSeq: [130, 240, 470, 920, 1830, 3640] },
  { code: 'RC-BAR-143', name: 'Black Dog Deluxe', cat: 'BLENDED WHISKY', mode: 'POUR', sku: 'BAR0109', acSeq: [150, 290, 560, 1110, 2200, 4380], nonAcSeq: [140, 260, 510, 1010, 2000, 3980] },
  { code: 'RC-BAR-144', name: 'Ballantines', cat: 'BLENDED WHISKY', mode: 'POUR', sku: 'BAR0107', acSeq: [120, 220, 420, 820, 1620, 3220], nonAcSeq: [110, 200, 380, 740, 1470, 2925] },
  { code: 'RC-BAR-145', name: 'Black & White', cat: 'BLENDED WHISKY', mode: 'POUR', sku: 'BAR0108', acSeq: [110, 200, 380, 750, 1480, 2935], nonAcSeq: [100, 180, 350, 680, 1340, 2665] },

  // 7. BOURBON (2)
  { code: 'RC-BAR-146', name: 'Jack Daniels', cat: 'BOURBON', mode: 'POUR', sku: 'BAR0117', acSeq: [180, 350, 690, 1370, 2730, 5435], nonAcSeq: [170, 320, 630, 1250, 2480, 4940] },
  { code: 'RC-BAR-147', name: 'Jim Beam', cat: 'BOURBON', mode: 'POUR', sku: 'BAR0121', acSeq: [140, 260, 510, 1010, 2010, 4005], nonAcSeq: [130, 240, 470, 920, 1830, 3640] },

  // 8. WHISKY (16)
  { code: 'RC-BAR-148', name: 'Woodburns', cat: 'WHISKY', mode: 'POUR', sku: 'BAR0166', acSeq: [160, 300, 590, 1160, 2300, 4580], nonAcSeq: [140, 270, 530, 1050, 2090, 4160] },
  { code: 'RC-BAR-149', name: 'Vat 69', cat: 'WHISKY', mode: 'POUR', sku: 'BAR0125', acSeq: [140, 260, 500, 980, 1940, 3865], nonAcSeq: [120, 230, 450, 890, 1760, 3510] },
  { code: 'RC-BAR-150', name: 'Oaksmith Nagomi', cat: 'WHISKY', mode: 'POUR', sku: 'BAR0132', acSeq: [110, 200, 380, 750, 1490, 2970], nonAcSeq: [100, 180, 350, 690, 1360, 2700] },
  { code: 'RC-BAR-151', name: 'Oaksmith Gold', cat: 'WHISKY', mode: 'POUR', sku: 'BAR0131', acSeq: [90, 160, 300, 580, 1150, 2290], nonAcSeq: [80, 140, 270, 530, 1050, 2080] },
  { code: 'RC-BAR-152', name: 'Oaksmith Silver', cat: 'WHISKY', mode: 'POUR', sku: 'BAR0133', acSeq: [80, 140, 260, 500, 990, 1965], nonAcSeq: [70, 130, 240, 460, 900, 1785] },
  { code: 'RC-BAR-153', name: 'Rockford Reserve', cat: 'WHISKY', mode: 'POUR', sku: 'BAR0135', acSeq: [90, 160, 300, 580, 1150, 2290], nonAcSeq: [80, 140, 270, 530, 1050, 2080] },
  { code: 'RC-BAR-154', name: 'Rockford Classic', cat: 'WHISKY', mode: 'POUR', sku: 'BAR0134', acSeq: [80, 150, 280, 550, 1080, 2145], nonAcSeq: [80, 140, 260, 500, 980, 1950] },
  { code: 'RC-BAR-155', name: "William Lawson's", cat: 'WHISKY', mode: 'POUR', sku: 'BAR0126', acSeq: [100, 190, 370, 730, 1440, 2855], nonAcSeq: [100, 180, 340, 660, 1310, 2595] },
  { code: 'RC-BAR-156', name: 'Blenders Pride Reserve', cat: 'WHISKY', mode: 'POUR', sku: 'BAR0130', acSeq: [90, 160, 300, 580, 1150, 2290], nonAcSeq: [80, 140, 270, 530, 1050, 2080] },
  { code: 'RC-BAR-157', name: 'Blenders Pride', cat: 'WHISKY', mode: 'POUR', sku: 'BAR0129', acSeq: [80, 150, 280, 550, 1080, 2145], nonAcSeq: [80, 140, 260, 500, 980, 1950] },
  { code: 'RC-BAR-158', name: 'Antiquity Blue', cat: 'WHISKY', mode: 'POUR', sku: 'BAR0128', acSeq: [90, 170, 320, 630, 1250, 2495], nonAcSeq: [90, 160, 300, 580, 1140, 2265] },
  { code: 'RC-BAR-159', name: 'Signature Premier', cat: 'WHISKY', mode: 'POUR', sku: 'BAR0136', acSeq: [90, 160, 300, 580, 1150, 2290], nonAcSeq: [80, 140, 270, 530, 1050, 2080] },
  { code: 'RC-BAR-160', name: 'Signature Rare', cat: 'WHISKY', mode: 'POUR', sku: 'BAR0137', acSeq: [80, 150, 280, 550, 1080, 2145], nonAcSeq: [80, 140, 260, 500, 980, 1950] },
  { code: 'RC-BAR-161', name: 'Royal Challenge', cat: 'WHISKY', mode: 'POUR', sku: 'BAR0141', acSeq: [60, 110, 200, 390, 770, 1535], nonAcSeq: [60, 100, 190, 360, 700, 1395] },
  { code: 'RC-BAR-162', name: 'Royal Stag', cat: 'WHISKY', mode: 'POUR', sku: 'BAR0143', acSeq: [60, 110, 200, 390, 770, 1535], nonAcSeq: [60, 100, 190, 360, 700, 1395] },
  { code: 'RC-BAR-163', name: 'Imperial Blue', cat: 'WHISKY', mode: 'POUR', sku: 'BAR0138', acSeq: [50, 90, 170, 330, 640, 1260], nonAcSeq: [50, 90, 160, 300, 580, 1145] },

  // 9. RUM (3)
  { code: 'RC-BAR-164', name: 'Bacardi Lemon', cat: 'RUM', mode: 'POUR', sku: 'BAR0158', acSeq: [90, 170, 330, 640, 1260, 2505], nonAcSeq: [90, 160, 300, 580, 1140, 2275] },
  { code: 'RC-BAR-166', name: 'Bacardi White', cat: 'RUM', mode: 'POUR', sku: 'BAR0159', acSeq: [90, 170, 320, 620, 1220, 2435], nonAcSeq: [80, 150, 290, 560, 1110, 2210] },
  { code: 'RC-BAR-167', name: 'Old Monk', cat: 'RUM', mode: 'POUR', sku: 'BAR0160', acSeq: [50, 90, 170, 330, 640, 1260], nonAcSeq: [50, 90, 160, 300, 580, 1145] },

  // 10. GIN (4)
  { code: 'RC-BAR-168', name: 'Jaisalmer', cat: 'GIN', mode: 'POUR', sku: 'BAR0147', acSeq: [180, 350, 690, 1370, 2730, 5435], nonAcSeq: [170, 320, 630, 1250, 2480, 4940] },
  { code: 'RC-BAR-169', name: 'Hapusa', cat: 'GIN', mode: 'POUR', sku: 'BAR0146', acSeq: [180, 350, 690, 1370, 2730, 5435], nonAcSeq: [170, 320, 630, 1250, 2480, 4940] },
  { code: 'RC-BAR-170', name: 'Bombay Sapphire', cat: 'GIN', mode: 'POUR', sku: 'BAR0144', acSeq: [150, 290, 570, 1120, 2230, 4435], nonAcSeq: [140, 270, 520, 1020, 2020, 4030] },
  { code: 'RC-BAR-171', name: 'Greater Than London Dry', cat: 'GIN', mode: 'POUR', sku: 'BAR0145', acSeq: [100, 190, 360, 710, 1400, 2790], nonAcSeq: [90, 170, 330, 650, 1280, 2535] },

  // 11. TEQUILA (2)
  { code: 'RC-BAR-172', name: 'Camino Real Gold', cat: 'TEQUILA', mode: 'POUR', sku: 'BAR0149', acSeq: [160, 310, 600, 1190, 2370, 4720], nonAcSeq: [150, 280, 550, 1080, 2150, 4290] },
  { code: 'RC-BAR-173', name: 'Camino Real Silver', cat: 'TEQUILA', mode: 'POUR', sku: 'BAR0148', acSeq: [160, 310, 600, 1190, 2370, 4720], nonAcSeq: [150, 280, 550, 1080, 2150, 4290] },

  // 12. VODKA (8)
  { code: 'RC-BAR-174', name: 'Grey Goose', cat: 'VODKA', mode: 'POUR', sku: 'BAR0151', acSeq: [250, 490, 960, 1910, 3800, 7580], nonAcSeq: [230, 450, 880, 1740, 3460, 6890] },
  { code: 'RC-BAR-175', name: 'Absolut', cat: 'VODKA', mode: 'POUR', sku: 'BAR0150', acSeq: [120, 230, 440, 870, 1730, 3435], nonAcSeq: [110, 210, 400, 790, 1570, 3120] },
  { code: 'RC-BAR-176', name: 'Smirnoff Minty Jamun', cat: 'VODKA', mode: 'POUR', sku: 'BAR0156', acSeq: [90, 170, 330, 640, 1260, 2505], nonAcSeq: [90, 160, 300, 580, 1140, 2275] },
  { code: 'RC-BAR-177', name: 'Smirnoff Green Apple', cat: 'VODKA', mode: 'POUR', sku: 'BAR0155', acSeq: [90, 170, 330, 640, 1260, 2505], nonAcSeq: [90, 160, 300, 580, 1140, 2275] },
  { code: 'RC-BAR-178', name: 'Smirnoff No. 21 Red', cat: 'VODKA', mode: 'POUR', sku: 'BAR0157', acSeq: [90, 170, 320, 620, 1220, 2435], nonAcSeq: [80, 150, 290, 560, 1110, 2210] },
  { code: 'RC-BAR-179', name: 'Magic Moments Vodka', cat: 'VODKA', mode: 'POUR', sku: 'BAR0154', acSeq: [60, 110, 210, 410, 810, 1610], nonAcSeq: [60, 110, 200, 380, 740, 1460] },
  { code: 'RC-BAR-180', name: 'Magic Moments Jamun', cat: 'VODKA', mode: 'POUR', sku: 'BAR0153', acSeq: [60, 110, 210, 410, 810, 1610], nonAcSeq: [60, 110, 200, 380, 740, 1460] },
  { code: 'RC-BAR-181', name: 'Magic Moments Apple', cat: 'VODKA', mode: 'POUR', sku: 'BAR0152', acSeq: [60, 110, 210, 410, 810, 1610], nonAcSeq: [60, 110, 200, 380, 740, 1460] },

  // 13. LIQUEUR (2)
  { code: 'RC-BAR-182', name: 'Jagermeister', cat: 'LIQUEUR', mode: 'POUR', sku: 'BAR0139', acSeq: [200, 390, 770, 1520, 3020, 6010], nonAcSeq: [190, 360, 700, 1380, 2740, 5460] },
  { code: 'RC-BAR-183', name: 'Absinthe', cat: 'LIQUEUR', mode: 'POUR', sku: 'BAR0164', acSeq: [190, 370, 730, 1440, 2870, 5710], nonAcSeq: [180, 340, 660, 1310, 2610, 5190] },

  // 14. MAHUA SPIRIT (1)
  { code: 'RC-BAR-184', name: 'Six Brothers', cat: 'MAHUA SPIRIT', mode: 'POUR', sku: 'BAR0165', acSeq: [130, 240, 460, 900, 1790, 3565], nonAcSeq: [120, 220, 420, 820, 1630, 3240] },

  // 15. FENI (1)
  { code: 'RC-BAR-185', name: 'Tinto Feni', cat: 'FENI', mode: 'POUR', sku: 'BAR0167', acSeq: [130, 250, 490, 960, 1900, 3790], nonAcSeq: [120, 230, 440, 870, 1730, 3445] },

  // 16. LOCAL SPIRITS (3)
  { code: 'RC-BAR-186', name: 'Orange City Vodka Jamun Mint', cat: 'LOCAL SPIRITS', mode: 'POUR', sku: 'BAR0162', acSeq: [40, 70, 130, 240, 470, 920], nonAcSeq: [40, 70, 120, 220, 420, 835] },
  { code: 'RC-BAR-187', name: 'Orange City Vodka', cat: 'LOCAL SPIRITS', mode: 'POUR', sku: 'BAR0161', acSeq: [40, 70, 120, 230, 440, 860], nonAcSeq: [40, 60, 110, 210, 400, 780] },
  { code: 'RC-BAR-188', name: 'Orange City Whisky', cat: 'LOCAL SPIRITS', mode: 'POUR', sku: 'BAR0163', acSeq: [40, 70, 120, 230, 440, 860], nonAcSeq: [40, 60, 110, 210, 400, 780] },

  // 17. PREMIUM BEER (11) — item-by-item column mapping per user confirmation
  { code: 'RC-BAR-189', name: 'Budweiser Mild', cat: 'PREMIUM BEER', mode: 'UNIT', sku: 'BAR0168', unitVars: [{ name: '500 ml', ml: 500, ac: 275, nonAc: 250 }, { name: '650 ml', ml: 650, ac: 355, nonAc: 320 }] },
  { code: 'RC-BAR-190', name: 'Carlsberg Smooth', cat: 'PREMIUM BEER', mode: 'UNIT', sku: 'BAR0170', unitVars: [{ name: '500 ml', ml: 500, ac: 275, nonAc: 250 }, { name: '650 ml', ml: 650, ac: 355, nonAc: 320 }] },
  { code: 'RC-BAR-191', name: 'Corona', cat: 'PREMIUM BEER', mode: 'UNIT', sku: 'BAR0171', unitVars: [{ name: '330 ml', ml: 330, ac: 290, nonAc: 260 }, { name: '500 ml', ml: 500, ac: 360, nonAc: 325 }] },
  { code: 'RC-BAR-192', name: 'Heineken', cat: 'PREMIUM BEER', mode: 'UNIT', sku: 'BAR0172', unitVars: [{ name: '330 ml', ml: 330, ac: 290, nonAc: 260 }] },
  { code: 'RC-BAR-193', name: 'Hoegaarden Peach', cat: 'PREMIUM BEER', mode: 'UNIT', sku: 'BAR0173', unitVars: [{ name: '330 ml', ml: 330, ac: 360, nonAc: 325 }] },
  { code: 'RC-BAR-194', name: 'Hoegaarden Raspberry', cat: 'PREMIUM BEER', mode: 'UNIT', sku: 'BAR0174', unitVars: [{ name: '330 ml', ml: 330, ac: 360, nonAc: 325 }] },
  { code: 'RC-BAR-195', name: 'Hoegaarden', cat: 'PREMIUM BEER', mode: 'UNIT', sku: 'BAR0175', unitVars: [{ name: '330 ml', ml: 330, ac: 360, nonAc: 325 }] },
  { code: 'RC-BAR-196', name: 'Kingfisher Mild', cat: 'PREMIUM BEER', mode: 'UNIT', sku: 'BAR0176', unitVars: [{ name: '500 ml', ml: 500, ac: 210, nonAc: 190 }, { name: '650 ml', ml: 650, ac: 290, nonAc: 260 }] },
  { code: 'RC-BAR-197', name: 'Kingfisher Ultra', cat: 'PREMIUM BEER', mode: 'UNIT', sku: 'BAR0177', unitVars: [{ name: '500 ml', ml: 500, ac: 275, nonAc: 250 }, { name: '650 ml', ml: 650, ac: 350, nonAc: 315 }] },
  { code: 'RC-BAR-198', name: 'LP Mild', cat: 'PREMIUM BEER', mode: 'UNIT', sku: 'BAR0179', unitVars: [{ name: '500 ml', ml: 500, ac: 180, nonAc: 160 }, { name: '650 ml', ml: 650, ac: 215, nonAc: 195 }] },
  { code: 'RC-BAR-199', name: 'Tuborg Mild', cat: 'PREMIUM BEER', mode: 'UNIT', sku: 'BAR0178', unitVars: [{ name: '500 ml', ml: 500, ac: 275, nonAc: 250 }, { name: '650 ml', ml: 650, ac: 290, nonAc: 260 }] },

  // 18. STRONG BEER (6)
  { code: 'RC-BAR-200', name: 'Budweiser Magnum', cat: 'STRONG BEER', mode: 'UNIT', sku: 'BAR0180', unitVars: [{ name: '500 ml', ml: 500, ac: 290, nonAc: 260 }, { name: '650 ml', ml: 650, ac: 355, nonAc: 320 }] },
  { code: 'RC-BAR-201', name: 'Carlsberg Elephant', cat: 'STRONG BEER', mode: 'UNIT', sku: 'BAR0169', unitVars: [{ name: '500 ml', ml: 500, ac: 290, nonAc: 260 }, { name: '650 ml', ml: 650, ac: 375, nonAc: 340 }] },
  { code: 'RC-BAR-202', name: 'Kingfisher Strong', cat: 'STRONG BEER', mode: 'UNIT', sku: 'BAR0181', unitVars: [{ name: '500 ml', ml: 500, ac: 235, nonAc: 210 }, { name: '650 ml', ml: 650, ac: 290, nonAc: 260 }] },
  { code: 'RC-BAR-203', name: 'Kingfisher Ultra Max', cat: 'STRONG BEER', mode: 'UNIT', sku: 'BAR0182', unitVars: [{ name: '500 ml', ml: 500, ac: 290, nonAc: 260 }, { name: '650 ml', ml: 650, ac: 375, nonAc: 340 }] },
  { code: 'RC-BAR-204', name: 'LP Strong', cat: 'STRONG BEER', mode: 'UNIT', sku: 'BAR0184', unitVars: [{ name: '500 ml', ml: 500, ac: 205, nonAc: 185 }, { name: '650 ml', ml: 650, ac: 260, nonAc: 235 }] },
  { code: 'RC-BAR-205', name: 'Tuborg Strong', cat: 'STRONG BEER', mode: 'UNIT', sku: 'BAR0183', unitVars: [{ name: '500 ml', ml: 500, ac: 235, nonAc: 210 }, { name: '650 ml', ml: 650, ac: 300, nonAc: 270 }] },

  // 19. CRAFT BEER (3)
  { code: 'RC-BAR-206', name: 'Hefeweizen', cat: 'CRAFT BEER', mode: 'POUR', sku: 'BAR0188', unitVars: [{ name: '330 ml', ml: 330, ac: 360, nonAc: 325 }] },
  { code: 'RC-BAR-207', name: 'Lager', cat: 'CRAFT BEER', mode: 'POUR', sku: 'BAR0189', unitVars: [{ name: '330 ml', ml: 330, ac: 360, nonAc: 325 }] },
  { code: 'RC-BAR-208', name: 'Belgian Wit', cat: 'CRAFT BEER', mode: 'POUR', sku: 'BAR0190', unitVars: [{ name: '330 ml', ml: 330, ac: 360, nonAc: 325 }] }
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

  const [menus, inv, tc] = await Promise.all([
    fetch(`${url}/rest/v1/kitchen_menu_items?tenant_id=eq.${TENANT_ID}&select=id,item_code,item_name,category,selling_price_ac,selling_price_non_ac,data`, { headers }).then(r => r.json()),
    fetch(`${url}/rest/v1/inventory?tenant_id=eq.${TENANT_ID}&status=eq.ACTIVE&item_code=like.BAR*&select=item_code,item_name,base_uom`, { headers }).then(r => r.json()),
    fetch(`${url}/rest/v1/tax_configurations?tenant_id=eq.${TENANT_ID}&select=*`, { headers }).then(r => r.json())
  ]);

  const invByCode = new Map(inv.map(i => [i.item_code, i]));
  const needDietCokeSku = !invByCode.has('BAR0207');
  const existingBar = menus.filter(m => (m.item_code || '').startsWith('RC-BAR-') || m.data?.routing === 'BAR' || m.data?.productionArea === 'BAR');

  let updates = 0;
  let creates = 0;
  let totalVariants = 0;
  const missingSkus = [];

  const now = new Date().toISOString();
  const updateList = [];
  const createList = [];

  for (const spec of BAR_MENU_ITEMS) {
    if (spec.sku && spec.sku !== 'BAR0207' && !invByCode.has(spec.sku)) {
      missingSkus.push(`${spec.code}:${spec.sku}`);
    }
    const existing = existingBar.find(m => m.item_code === spec.code) || existingBar.find(m => (m.item_name || '').toLowerCase() === spec.name.toLowerCase());
    const menuId = existing?.id || `menu-item-${spec.code.toLowerCase()}`;

    let variants = [];
    let baseAc = spec.ac ?? null;
    let baseNonAc = spec.nonAc ?? null;

    if (spec.mode === 'RECIPE') {
      const recId = existing?.data?.recipeId || null;
      variants = [{
        id: `${menuId}_reg`,
        name: 'Regular',
        sellingPrice: baseNonAc,
        sellingPriceAC: baseAc,
        sellingPriceNonAC: baseNonAc,
        availabilityStatus: 'AVAILABLE',
        recipeId: recId
      }];
    } else if (spec.acSeq) {
      variants = mkPourVars(menuId, spec.sku, spec.acSeq, spec.nonAcSeq);
      baseAc = spec.acSeq[0];
      baseNonAc = spec.nonAcSeq[0];
    } else if (spec.unitVars) {
      variants = mkUnitVars(menuId, spec.sku, spec.unitVars);
      baseAc = spec.unitVars[0].ac;
      baseNonAc = spec.unitVars[0].nonAc;
    }
    totalVariants += variants.length;

    const nextData = {
      ...(existing?.data || {}),
      id: menuId,
      tenantId: TENANT_ID,
      itemCode: spec.code,
      itemName: spec.name,
      category: spec.cat,
      description: spec.desc !== undefined ? spec.desc : (existing?.data?.description || ''),
      sellingPrice: baseNonAc,
      sellingPriceAC: baseAc,
      sellingPriceNonAC: baseNonAc,
      consumptionMode: spec.mode,
      linkedInventorySku: spec.sku || null,
      recipeId: spec.mode === 'RECIPE' ? (existing?.data?.recipeId || null) : null,
      hasVariants: variants.length > 0,
      variants,
      routing: 'BAR',
      productionArea: 'BAR',
      dietaryType: 'VEG',
      lifecycleStatus: 'ACTIVE',
      availabilityStatus: existing?.data?.availabilityStatus || 'AVAILABLE',
      updatedAt: now
    };
    if (!nextData.createdAt) nextData.createdAt = now;

    if (existing) {
      updates++;
      updateList.push({ id: existing.id, item_code: spec.code, item_name: spec.name, category: spec.cat, selling_price_ac: baseAc, selling_price_non_ac: baseNonAc, data: nextData, updated_at: now });
    } else {
      creates++;
      createList.push({ id: menuId, tenant_id: TENANT_ID, item_code: spec.code, item_name: spec.name, category: spec.cat, selling_price_ac: baseAc, selling_price_non_ac: baseNonAc, data: nextData, created_at: now, updated_at: now });
    }
  }

  console.log(`=== BAR MENU MIGRATION PLAN (${APPLY ? 'APPLY' : 'DRY-RUN'}) ===`);
  console.log(`Total Bar items in spec: ${BAR_MENU_ITEMS.length} | Update in-place: ${updates} | Create new: ${creates} | Total variants: ${totalVariants}`);
  console.log(`Create Diet Coke SKU BAR0207: ${needDietCokeSku} | Missing other SKUs: ${missingSkus.length ? missingSkus.join(', ') : '0'}`);
  console.log('Tax categoryDefaults update: +11 Bar categories -> ALCOHOL_SPIRITS / ALCOHOL_BEER / RESTAURANT_BEVERAGE');

  if (!APPLY) return;

  if (needDietCokeSku) {
    const dcPayload = {
      uuid: crypto.randomUUID(),
      tenant_id: TENANT_ID,
      item_code: 'BAR0207',
      item_name: 'Diet Coke',
      item_type: 'FINISHED_GOOD',
      category_code: 'CAT-BAR-MIXERS',
      base_uom: 'PCS',
      opening_stock: 0,
      reorder_level: 12,
      unit_valuation: 35,
      default_location_code: 'LOC-BAR',
      default_supplier_code: 'SUP-105',
      version: 1,
      status: 'ACTIVE',
      data: { id: 'inv-bar0207', itemCode: 'BAR0207', itemName: 'Diet Coke', itemType: 'FINISHED_GOOD', categoryCode: 'CAT-BAR-MIXERS', baseUom: 'PCS', purchaseUom: 'CASE', packSize: 24, defaultLocationCode: 'LOC-BAR', preferredSupplierCode: 'SUP-105', unitValuation: 35, department: 'BAR', status: 'ACTIVE' }
    };
    const iRes = await fetch(`${url}/rest/v1/inventory`, { method: 'POST', headers, body: JSON.stringify(dcPayload) });
    if (!iRes.ok) throw new Error('BAR0207 insert failed: ' + await iRes.text());
  }

  for (const u of updateList) {
    const { id, ...payload } = u;
    const res = await fetch(`${url}/rest/v1/kitchen_menu_items?id=eq.${id}&tenant_id=eq.${TENANT_ID}`, { method: 'PATCH', headers, body: JSON.stringify(payload) });
    if (!res.ok) throw new Error(`Update failed ${u.item_code}: ${await res.text()}`);
  }
  if (createList.length > 0) {
    const res = await fetch(`${url}/rest/v1/kitchen_menu_items`, { method: 'POST', headers, body: JSON.stringify(createList) });
    if (!res.ok) throw new Error('Create failed: ' + await res.text());
  }

  // Update tax_configurations itemTaxMappings.categoryDefaults
  const rawTc = tc[0];
  const inner = rawTc?.data?.data?.data || rawTc?.data?.data || rawTc?.data || rawTc;
  const prevMappings = inner.itemTaxMappings || { __default: 'RESTAURANT_FOOD', itemOverrides: {}, categoryDefaults: {} };
  const nextCatDefaults = {
    ...(prevMappings.categoryDefaults || {}),
    'SINGLE MALT': 'ALCOHOL_SPIRITS',
    'BLENDED WHISKY': 'ALCOHOL_SPIRITS',
    'BOURBON': 'ALCOHOL_SPIRITS',
    'WHISKY': 'ALCOHOL_SPIRITS',
    'RUM': 'ALCOHOL_SPIRITS',
    'GIN': 'ALCOHOL_SPIRITS',
    'TEQUILA': 'ALCOHOL_SPIRITS',
    'VODKA': 'ALCOHOL_SPIRITS',
    'LIQUEUR': 'ALCOHOL_SPIRITS',
    'MAHUA SPIRIT': 'ALCOHOL_SPIRITS',
    'FENI': 'ALCOHOL_SPIRITS',
    'LOCAL SPIRITS': 'ALCOHOL_SPIRITS',
    'BREEZERS': 'ALCOHOL_SPIRITS',
    'COCKTAILS': 'ALCOHOL_SPIRITS',
    'MOCKTAILS': 'RESTAURANT_BEVERAGE',
    'BEVERAGES': 'RESTAURANT_BEVERAGE',
    'PREMIUM BEER': 'ALCOHOL_BEER',
    'STRONG BEER': 'ALCOHOL_BEER',
    'CRAFT BEER': 'ALCOHOL_BEER'
  };
  const nextTcData = {
    ...inner,
    itemTaxMappings: {
      ...prevMappings,
      categoryDefaults: nextCatDefaults
    }
  };
  const tRes = await fetch(`${url}/rest/v1/tax_configurations?id=eq.${rawTc.id}&tenant_id=eq.${TENANT_ID}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ data: nextTcData })
  });
  if (!tRes.ok) throw new Error('Tax config update failed: ' + await tRes.text());

  console.log('✔ Bar menu + BAR0207 + tax_configurations applied to Supabase.');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});

