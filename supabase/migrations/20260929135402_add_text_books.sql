create table public.text_books (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  title text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, owner_id)
);

alter table public.texts add column book_id uuid;

alter table public.texts
  add constraint texts_book_owner_fkey
  foreign key (book_id, owner_id) references public.text_books(id, owner_id) on delete set null (book_id);

create index text_books_owner_id_idx on public.text_books(owner_id);
create index texts_book_id_idx on public.texts(book_id);

create trigger text_books_touch_updated_at
before update on public.text_books
for each row execute function public.touch_updated_at();

alter table public.text_books enable row level security;

revoke all on table public.text_books from anon, authenticated;
grant select, insert, update, delete on table public.text_books to authenticated;

create policy "read own text books"
on public.text_books for select
to authenticated
using ((select auth.uid()) = owner_id);

create policy "create own text books"
on public.text_books for insert
to authenticated
with check ((select auth.uid()) = owner_id);

create policy "update own text books"
on public.text_books for update
to authenticated
using ((select auth.uid()) = owner_id)
with check ((select auth.uid()) = owner_id);

create policy "delete own text books"
on public.text_books for delete
to authenticated
using ((select auth.uid()) = owner_id);
