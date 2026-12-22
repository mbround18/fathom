-- The profiles an operator kept for one converge (spec 072 FR-007): its retry covers the same ones.
-- Null means every profile assigned to the hosts, as every converge before this. Additive, so an
-- older server ignores it.
alter table runs add column converge_profiles text[]
    check (converge_profiles is null or cardinality(converge_profiles) > 0);
