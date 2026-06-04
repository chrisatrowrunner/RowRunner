-- Security fix C1 — server-side order pricing
--
-- Before: clients inserted into `orders`/`order_items` directly with
-- client-supplied subtotal/tax/total and per-item prices, and the INSERT
-- policy allowed customer_id IS NULL (so even the public anon key could create
-- an order for any amount). This moves all money math to the server and removes
-- the direct-insert path.
--
-- NOTE: payment capture is intentionally out of scope here (the app currently
-- takes no payment). This fix closes the price-tampering hole; wire a verified
-- PaymentIntent into create_order() when payments are added.
--
-- ⚠️ Review + test against a copy of the DB before applying — this changes RLS.

-- H1 reconciliation: ensure the customer-contact columns the app writes exist
-- (they were used by checkout.tsx but absent from migrations / schema drift).
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS customer_name  TEXT;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS customer_email TEXT;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS customer_phone TEXT;

CREATE OR REPLACE FUNCTION public.create_order(
  p_venue_id          uuid,
  p_restaurant_id     uuid,
  p_section           text,
  p_row               text,
  p_seat              text,
  p_customer_name     text,
  p_customer_email    text,
  p_customer_phone    text,
  p_notes             text,
  p_allergy_notes     text,
  p_tip_percent       int,
  p_custom_tip_dollars numeric,
  p_timing_type       text,
  p_scheduled_at      timestamptz,
  p_items             jsonb   -- [{ "menu_item_id": uuid, "quantity": int }, ...]
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order_id   uuid;
  v_subtotal   numeric(10,2) := 0;
  v_tax        numeric(10,2);
  v_service_fee numeric(10,2) := 2.50;
  v_tip        numeric(10,2);
  v_total      numeric(10,2);
  v_item       jsonb;
  v_price      numeric(10,2);
  v_qty        int;
BEGIN
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'Order must contain at least one item';
  END IF;
  IF jsonb_array_length(p_items) > 50 THEN
    RAISE EXCEPTION 'Too many line items';
  END IF;

  -- restaurant must belong to the venue
  IF NOT EXISTS (
    SELECT 1 FROM public.restaurants r
    WHERE r.id = p_restaurant_id AND r.venue_id = p_venue_id
  ) THEN
    RAISE EXCEPTION 'Invalid restaurant for venue';
  END IF;

  -- subtotal from SERVER-SIDE prices; every item must belong to the restaurant
  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    v_qty := COALESCE((v_item->>'quantity')::int, 0);
    IF v_qty < 1 OR v_qty > 50 THEN
      RAISE EXCEPTION 'Invalid quantity';
    END IF;
    SELECT mi.price INTO v_price
      FROM public.menu_items mi
      WHERE mi.id = (v_item->>'menu_item_id')::uuid
        AND mi.restaurant_id = p_restaurant_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Menu item % is not available at this restaurant', v_item->>'menu_item_id';
    END IF;
    v_subtotal := v_subtotal + (v_price * v_qty);
  END LOOP;

  -- server-computed money (tax + fixed service fee; tip is customer-chosen but clamped)
  v_tax := round(v_subtotal * 0.07, 2);
  IF p_custom_tip_dollars IS NOT NULL THEN
    v_tip := round(GREATEST(p_custom_tip_dollars, 0), 2);
  ELSE
    v_tip := round(v_subtotal * (LEAST(GREATEST(COALESCE(p_tip_percent, 0), 0), 100)::numeric / 100), 2);
  END IF;
  v_total := v_subtotal + v_tax + v_service_fee + v_tip;

  INSERT INTO public.orders (
    venue_id, restaurant_id, customer_id,
    customer_name, customer_email, customer_phone,
    status, section, "row", seat, notes, allergy_notes,
    subtotal, tax, service_fee, tip_percent, tip_amount, total,
    timing_type, scheduled_at
  ) VALUES (
    p_venue_id, p_restaurant_id, auth.uid(),
    p_customer_name, p_customer_email, p_customer_phone,
    'pending', p_section, p_row, p_seat, p_notes, p_allergy_notes,
    v_subtotal, v_tax, v_service_fee, p_tip_percent, v_tip, v_total,
    COALESCE(p_timing_type, 'asap'), p_scheduled_at
  )
  RETURNING id INTO v_order_id;

  -- line items with SERVER name + price (client values are ignored)
  INSERT INTO public.order_items (order_id, menu_item_id, name, price, quantity)
  SELECT v_order_id,
         mi.id,
         mi.name,
         mi.price,
         (it->>'quantity')::int
  FROM jsonb_array_elements(p_items) AS it
  JOIN public.menu_items mi ON mi.id = (it->>'menu_item_id')::uuid;

  RETURN v_order_id;
END;
$$;

GRANT EXECUTE ON FUNCTION public.create_order(
  uuid, uuid, text, text, text, text, text, text, text, text,
  int, numeric, text, timestamptz, jsonb
) TO anon, authenticated;

-- Remove the direct client INSERT paths — orders/order_items may now only be
-- created via create_order() (which runs as definer and validates everything).
DROP POLICY IF EXISTS "Customers can create orders" ON public.orders;
DROP POLICY IF EXISTS "Order items insert with order" ON public.order_items;
