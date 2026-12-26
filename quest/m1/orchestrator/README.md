# Deterministic orchestration, WIP caps, and efficiency visibility

## Goal

Shift swarm compute from coordination, review churn, and idle WIP piles back toward net-new product code by making `quest next`'s remaining mechanical gates deterministic, capping per-repo open WIP on `dispatch_start`, spiking T3 Code's durable workflow engine as the primary orchestrator, and surfacing net-new product-code spend efficiency on `kixel.quest`.
