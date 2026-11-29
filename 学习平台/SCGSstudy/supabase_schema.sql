-- 学习平台账号同步表（在 Supabase 控制台 → SQL Editor 里整段执行一次）
-- 结构刻意保持通用：只存“用户 + 数据键 + JSON”，不依赖 Supabase 特有的业务表设计，
-- 以后要迁移到 Cloudflare D1 时，把这张表原样导成 JSON 再导入即可。

create table if not exists public.study_sync (
  user_id    uuid        not null references auth.users(id) on delete cascade,
  data_key   text        not null,
  value      jsonb       not null,
  updated_at timestamptz not null default now(),
  primary key (user_id, data_key)
);

alter table public.study_sync enable row level security;

-- 每个账号只能读写自己的行
drop policy if exists "study_sync_own_rows" on public.study_sync;
create policy "study_sync_own_rows"
  on public.study_sync
  for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- 便于按用户拉取
create index if not exists study_sync_user_idx on public.study_sync (user_id);
