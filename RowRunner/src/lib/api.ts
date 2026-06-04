/**
 * RowRunner Supabase API helpers
 * Use these to fetch venues, restaurants, menu items, and create orders
 */
import { supabase } from './supabase';

export type Venue = { id: string; name: string; slug: string | null };
export type Restaurant = { id: string; venue_id: string; name: string; category: string | null; eta_minutes: number };
export type MenuItem = { id: string; restaurant_id: string; name: string; description: string | null; price: number; section: string | null };

export async function fetchVenues(): Promise<Venue[]> {
  const { data, error } = await supabase.from('venues').select('id, name, slug').order('name');
  if (error) throw error;
  return data ?? [];
}

export async function fetchRestaurants(venueId: string): Promise<Restaurant[]> {
  const { data, error } = await supabase
    .from('restaurants')
    .select('id, venue_id, name, category, eta_minutes')
    .eq('venue_id', venueId)
    .order('name');
  if (error) throw error;
  return data ?? [];
}

export async function fetchMenuItems(restaurantId: string): Promise<MenuItem[]> {
  const { data, error } = await supabase
    .from('menu_items')
    .select('id, restaurant_id, name, description, price, section')
    .eq('restaurant_id', restaurantId)
    .order('section')
    .order('name');
  if (error) throw error;
  return data ?? [];
}

// Order creation is intentionally NOT exposed as a client helper. Orders must be
// created via the `create_order` Postgres RPC (see migration
// 20240223000001_create_order_rpc.sql and app/(customer)/checkout.tsx), which
// computes all prices/totals server-side. Inserting into `orders`/`order_items`
// directly from the client is blocked by RLS.
