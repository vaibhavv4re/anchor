# Anchor Menu Update — Change & Import Review Report

## Sources compared
- Previous food reference: `Anchor_Food_Menu_and_Categories(1).md`
- New food sources: `Anchor AC Menu.pdf` and `Anchor Non AC Menu.pdf` (13 pages each)
- Existing bar reference: `Anchor_Harbor_Bar_Menu_Extracted_Items_and_Pricing(1).md`

## Executive summary

The new PDFs are a replacement food menu with separate AC and Non-AC price tiers. The updated master reference consolidates both price points into one row per logical item/variant. The new PDFs do not contain a bar menu; the existing bar reference is copied unchanged.

## New categories / sections and additions to flag

- **Soups:** Achari Caldo Verde, Pulicat Crab Rasam and Agri Paaya Soup are added to the previous soup list.
- **Sharing Plates → From the Garden:** Crocante Board and Húmus de Grão-de-Bico are new.
- **Sharing Plates → From the Pasture:** Chicken Wontons, Calcutta Chicken Chilli, Crispy Chicken Tenders, Old Bombay Mutton Kheema, Bombil Fry, Kerala Mutton Pepper Varattu and Chicken Cashew – Vindaloo style are new.
- **Sharing Plates → From the Tandoor:** Anda Tandoori, Half Thecha Chicken Tandoori and Korlai Lamb Chops are new. Tandoori Aloo is now labelled Kala Tandoori Aloo; Banjara Broccoli Tikka is now Aam Kasundi Broccoli Tikka.
- **Sharing Plates → From the Ocean:** Vanjaram Surmai Rawa Fry is new.
- **Mains → Timeless Favourites:** This is a new section in the extracted reference, with ten listed dishes.
- **Coastal Curries:** The new PDF explicitly lists Goan Pomfret Curry, Andhra Prawn Vepudu, Surmai Kolumbu and Koli Bombil Curry, plus Fresh Catch of the Day.
- **Breads:** Tandlachi Bhakri is new.
- **Dessert Armário:** Mawa Gulab Jamun and Vanilla Ice Cream are listed; Alphonso Mango is now named Alphonso Mango Serradura.

## Structural / naming changes

- The previous `From the Wood Fired Grill` section does not appear in the new PDFs.
- `Tandoori Aloo` is now `Kala Tandoori Aloo`.
- `Banjara Broccoli Tikka` is now `Aam Kasundi Broccoli Tikka`.
- `Alphonso Mango` is now `Alphonso Mango Serradura`.
- The old extracted reference included Home-baked Poiee, Whole Wheat Ajwaini Tawa Paratha and Home-baked Bebinca Cake; these do not appear in the new PDFs.
- The old extracted reference included Mutton and Mixed variants under some Chinese noodle/rice preparations; those variants do not appear in the new PDFs.
- The previous coastal-curry labels differ from the new explicit dish names. Treat absent old names as candidates for retirement only after chef/owner confirmation.

## Price model

- AC and Non-AC PDFs list the same menu with different price tiers.
- Store both prices on the same logical menu item/variant using the existing AC and NON_AC price fields (or their current application equivalents).
- `As per catch` is variable pricing, not ₹0 and not an empty fixed price.
- Do not create duplicate menu items solely to represent AC and Non-AC.

## Critical source conflict — approval required

`Agri Anda Masala` appears twice in the new PDFs:
- Under **Indian Regional**: AC ₹450; Non-AC ₹365.
- Under **Timeless Favourites**: AC ₹440; Non-AC ₹360.

The PDF does not explain whether this is one item duplicated with inconsistent prices or two different preparations. Keep the conflict visible and obtain confirmation before import. Do not silently select one price or merge the records.

## Bar menu status

No new bar PDF was included. The bar reference is therefore unchanged. Supply the latest bar PDF before making any bar-category, brand, serving-size or price changes.

## Pre-import approval checklist

1. Resolve the duplicate `Agri Anda Masala` listing and price difference.
2. Confirm whether old items missing from the new print menu should be archived, hidden, or retained in the live catalog.
3. Confirm the Anchor category mapping for `Timeless Favourites` and the four Sharing Plates sub-sections.
4. Confirm AC/Non-AC prices map to the existing AC and NON_AC price fields.
5. Preserve existing item codes, recipe/BOM links, inventory links, tax settings and availability unless separately reviewed.
6. Do not treat this as a bar-menu update.
7. Review the workbook import preview and test in local Menu Review Mode before any cloud sync.
