# In the shape PVE 9.3 writes and prints them, with example addresses and names.
# cluster.fw: the security group as first created by hand, without the
# managed comment prefix. host.fw: one worker node with the interface-matched
# host rules. host-source.fw: the same node earlier, with the first,
# source-matched rules that IPv6 link-local got past. vm.fw: the isolation
# test VM, with its harness-only SSH rule.
# pvesh-missing-*.stderr: pvesh get of a zone and a subnet that do not exist
# (exit 255). pve-firewall-status.txt, iptables-host-in.txt and
# ip6tables-host-in.txt: the status line and the PVEFW-HOST-IN chain as
# compiled, both families.
