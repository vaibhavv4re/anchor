# Anchor Inventory Manager Guide: Units, Packs and Stock

This guide explains how to set up and maintain packaging for an inventory item. It is written for the person who receives goods and checks stock.

## 1. The simple idea

An item can have more than one way of measuring it. Anchor should keep one real stock quantity and show its useful equivalents.

Example: one supplier sells beer in a case. Each case has 12 bottles and each bottle has 650 ml.

- 1 CASE = 12 BOTTLES
- 1 BOTTLE = 650 ML
- 5 CASES = 60 BOTTLES = 39,000 ML = 39 L

These are different views of the same stock. Do not add them together.

## 2. Before you configure an item

Keep the supplier's latest invoice or catalogue in front of you. Confirm:
1. The exact inventory item/SKU.
2. Supplier name.
3. What the supplier calls the pack (case, carton, bag, tin, bottle).
4. How many inner units are in one pack.
5. The size of each inner unit (for example, 650 ml).
6. Whether staff use the item by full unit, by weight/volume, or through a recipe.

Never guess pack quantities. Ask the supplier or check the label.

## 3. Create a packaging hierarchy

For a new or existing item, open **Inventory Manager Workspace → Master Data → Packaging & Pack Sizes**. Select the inventory item and supplier, then enter the pack and contents. This screen saves supplier-specific definitions for future goods receipts.

For the beer example, enter the levels in this order:

| Level | Unit | How many of the next level? |
|---|---|---:|
| 1 | CASE | 12 BOTTLES |
| 2 | BOTTLE | 650 ML |
| 3 | ML | Smallest stock/content unit |

Mark CASE as a purchase unit. Mark BOTTLE as a unit staff can sell/issue if whole bottles are sold. Mark ML as the consumption unit if drinks are poured or recipes use millilitres.

The supplier-specific definition matters. If Supplier A sells 12 bottles per case and Supplier B sells 24, create two definitions for the same inventory item. Do not create a duplicate SKU just because the supplier's pack is different. For a direct pack-to-weight/volume item (for example, one 25 KG bag), set the inner unit and content unit to the same unit (KG); Anchor stores a direct BAG → KG conversion.

## 4. Choose how the item is consumed

Choose the mode that matches real operations:

- **UNIT** — staff use or sell a complete bottle, can, packet or piece. Example: sell one sealed beer bottle.
- **POUR / VOLUME / WEIGHT** — staff use part of the contents. Example: pour 330 ml from a 650 ml bottle, or use 250 g from a bag.
- **RECIPE** — a menu recipe uses a measured quantity of this item. The recipe remains the source of the quantity.

Do not configure the same sale line to deduct both a full bottle and its millilitres.

## 5. Receive stock

When a delivery arrives:
1. Select the correct inventory item.
2. Select the supplier.
3. Enter the quantity exactly as invoiced.
4. Select the supplier's purchase pack (for example CASE).
5. Enter the invoice cost and complete the normal goods-receipt checks.
6. Confirm the converted content quantity before posting.

Example: receive 5 CASES. Anchor calculates 60 BOTTLES and 39 L. The receipt must preserve the pack conversion used on that date. Anchor posts the resulting content quantity in the item's canonical stock UOM, while the GRN retains the supplier pack and conversion snapshot.

## 6. Understand the stock display

Before any use, the display can show:

- 5 cases
- 60 bottles
- 39 litres

This is one stock balance, not 5 + 60 + 39 units.

After one full bottle is sold, the content balance is 38.35 L, equivalent to 59 full bottles. The case that was opened is no longer a sealed case; show it as loose bottles if the operation tracks case opening.

After 330 ml is poured from a fresh bottle, the balance is 38.67 L. One bottle is open with 320 ml remaining. That partial bottle must not be counted as one full sealed bottle.

## 7. Edit an existing configuration safely

1. Open the inventory item and review its current supplier packaging.
2. Compare it with the latest supplier invoice/label.
3. Change the supplier's pack definition only for future receipts.
4. Do not rewrite old receipts or old stock movements.
5. If the supplier changes from 12 to 24 bottles per case, create a new effective definition/version rather than silently changing the historical one.
6. Check the stock balance and the next goods receipt before using the change in normal operations.

If the item already has stock, do not change its base unit or packaging definition casually. Ask the inventory controller to review the current balance and ledger first.

## 8. Yield and wastage are different

- **Packaging conversion** tells Anchor how much is inside a supplier pack.
- **Yield** tells Anchor how much usable product remains after preparation. Example: 10 kg whole chicken produces 8 kg usable meat (80% yield).
- **Wastage** records what was actually lost or discarded.

Do not reduce the pack conversion to account for preparation loss. Record yield and actual wastage separately.

## 9. Daily checks

At the end of the shift:
- Count sealed cases/packs.
- Count loose sealed bottles/units if tracked.
- Check opened bottles and their remaining content.
- Record spills, breakage, spoilage and preparation loss as wastage.
- Investigate differences before posting a stock adjustment.

## 10. Important safety rules

- Never add case count, bottle count and litre equivalent together.
- Never use a weight conversion for a volume item (KG to L) unless a product-specific density conversion has been explicitly approved.
- Never change historical receipt conversions.
- Never create another SKU just to represent a different supplier pack.
- Never post a stock adjustment to hide a missing or incorrect conversion.
- Test a new definition with a sample receipt and controlled test consumption before using it in live operations.

## 11. Worked example

A delivery is 5 cases, 12 bottles per case, 650 ml per bottle.

- Purchased: 5 CASE
- Stock equivalent: 60 BOTTLE
- Content: 39,000 ML (39 L)

A full bottle sale consumes 1 BOTTLE = 650 ML.

A 330 ml pour consumes 330 ML from the aggregate stock balance. Tracking the identity and remaining 320 ML of that particular opened bottle is a future extension, not part of this release.

A recipe requiring 45 ml consumes 45 ML through the recipe/BOM.

All three operations reduce the same underlying stock balance.


## Unit selection and standardisation

Packaging setup uses the existing **Units of Measure (UOM)** master. The Purchase pack unit and Inner unit dropdowns use active Count & Packaging units; Content unit uses active compatible Weight, Volume, and non-container Count units. Users should not type unit codes into packaging setup.

If a required unit is missing, an authorised Inventory Admin should add it through **Master Data → Units of Measure** first. Then reopen Packaging & Pack Sizes. Do not create a duplicate alias or invent a new unit code for a supplier's wording; map supplier terminology to an existing canonical unit wherever possible.

The UOM master defines measurement units and compatible measurement ratios. Packaging definitions separately define supplier-specific relationships such as 1 CASE = 12 BOTTLES and 1 BOTTLE = 650 ML. A CASE or BOTTLE does not acquire a global conversion ratio from the UOM master.


## Purchase Order Builder

When a supplier and catalogue item are selected, Anchor looks for a packaging definition matching that supplier and SKU. If one is available, the PO line defaults to that purchase pack. The UOM selector on the line lets the manager choose another configured pack for the same supplier and item.

If the required supplier pack is not configured, use **+ Add pack** on the PO line. This opens a quick setup window without leaving the PO. Enter the pack, number of inner units, inner unit, content quantity and content UOM. Save it to the item and supplier; the new pack is selected on the current PO line and is available on future POs.

PO catalogue and negotiated prices are expressed per selected purchase pack. If a supplier catalogue price is per LTR and the selected pack contains 7.8 LTR, Anchor calculates the equivalent catalogue reference price per CASE. The manager's PO price override is also per CASE. Confirm the supplier's actual pricing basis before submitting.

The PO line stores the selected purchase UOM and a snapshot of its packaging definition. Goods Receipt should use the pack ordered on that PO line, even if the item packaging master is edited later. PO creation does not add stock; stock is added only when the GRN is posted.


## Live Store Balances: packaging equivalents

Live Store Balances keeps the canonical stock quantity as the authoritative balance and valuation basis. Where an item has active packaging definitions, the Qty On Hand cell can also show mathematical equivalents using the configured supplier pack hierarchy.

Use the **Pack display** selector:
- **Compact** shows the default/reference pack first and indicates when other pack definitions exist.
- **Expanded** shows all active supplier pack references for the SKU.

Each equivalent is labelled with its supplier and reference pack. When multiple suppliers use different pack sizes, the displayed equivalents are alternative calculations of the same canonical stock balance; they must never be added together.

These figures do not prove how many sealed cases, loose bottles or partially opened bottles physically exist. Live Store Balances does not yet maintain individual package-instance state. The canonical quantity remains the source for valuation and stock availability.
