-- Make public review reads respect the caller's table privileges and RLS.
-- Anonymous users retain access only to the fields intentionally displayed on
-- the storefront; signed-in users retain the existing owner-only table policy.
begin;

grant select (product_id, rating, review_text, created_at)
  on public.product_reviews to anon;

drop policy if exists product_reviews_public_read on public.product_reviews;
create policy product_reviews_public_read on public.product_reviews
  for select to anon
  using (true);

create or replace view public.product_reviews_public
with (security_barrier = true, security_invoker = true)
as
  select product_id, rating, review_text, created_at
  from public.product_reviews;

revoke all on public.product_reviews_public from PUBLIC, anon, authenticated;
grant select on public.product_reviews_public to anon, authenticated;

comment on view public.product_reviews_public is
  'Public review projection; invoker permissions and RLS apply; excludes customer and order identifiers.';

commit;
