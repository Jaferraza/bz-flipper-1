-- Add candidate_quantity and required_budget to item_state.
-- candidate_quantity is min(best_buy_quantity, best_sell_quantity) when both are > 0,
-- or best_buy_quantity if buy > 0, else NULL.
-- required_budget is ROUND(buy_order_price * candidate_quantity, 2).

ALTER TABLE item_state ADD COLUMN candidate_quantity INTEGER;
ALTER TABLE item_state ADD COLUMN required_budget REAL;

UPDATE item_state SET candidate_quantity = CASE
    WHEN best_buy_quantity > 0 AND best_sell_quantity > 0 THEN MIN(best_buy_quantity, best_sell_quantity)
    WHEN best_buy_quantity > 0 THEN best_buy_quantity
    ELSE NULL
  END
WHERE buy_order_price IS NOT NULL AND sell_offer_price IS NOT NULL;

UPDATE item_state SET required_budget = ROUND(buy_order_price * candidate_quantity, 2)
WHERE candidate_quantity IS NOT NULL;
