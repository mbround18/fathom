#!/usr/bin/env perl
# Give every source file the time its content last changed, as seen by the CI target cache.
#
# Cargo rebuilds a crate when a source file is newer than the last build. The CI slices share one
# target cache across worktrees, and Dagger reuses an upload by content, with the times it first
# had. So a file edited in worktree A before worktree B's run looked older than B's build, and Cargo
# checked A against B's code. The record of (time, sum, path) lives in the cache itself, so a file
# whose content differs from the previous run gets the current time and its crate is rebuilt.
#
# Usage: source-times.pl <record file>   (run from the source root)
use strict;
use warnings;
use Digest::SHA;
use File::Find;

my $record = shift or die "usage: source-times.pl <record file>\n";
my $now    = time;
my (%seen, @lines);
if (open my $in, '<', $record) {
    while (<$in>) {
        chomp;
        my ($time, $sum, $path) = split / /, $_, 3;
        $seen{$path} = [$time, $sum] if defined $path;
    }
}
my $changed = 0;
find({
    no_chdir => 1,
    wanted   => sub {
        if (-d && !-l && m{/(?:target|node_modules|\.git)$}) { $File::Find::prune = 1; return }
        return if -l || !-f;
        my $sum  = Digest::SHA->new(256)->addfile($_, 'b')->hexdigest;
        my $old  = $seen{$_};
        my $same = $old && $old->[1] eq $sum;
        my $time = $same ? $old->[0] : $now;
        $changed++ unless $same;
        utime $time, $time, $_ or die "source-times: $_: $!\n";
        push @lines, "$time $sum $_\n";
    },
}, '.');
open my $out, '>', "$record.new" or die "source-times: $record.new: $!\n";
print $out @lines;
close $out or die "source-times: $record.new: $!\n";
rename "$record.new", $record or die "source-times: $record: $!\n";
print "source-times: $changed of ${\scalar @lines} files changed since the last run on this cache\n";
