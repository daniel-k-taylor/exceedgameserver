export default class QueueManager {
    constructor(database, server_config, discord_connection, room_manager) {
        this.database = database
        this.discord_connection = discord_connection
        this.room_manager = room_manager
        this.running_match_id = 1
        this.queue_config = server_config["queue_config"]
        this.decks = server_config["decks"]

        this.initQueues()
    }

    initQueues() {
        this.queues = []
        for (const config of this.queue_config) {
            var queue = {
                id: config["id"],
                name: config["name"],
                season_restriction: config.season_restriction,
                custom_allowed: config.custom_allowed,
                banned: config.banned,
                starting_timer: config.starting_timer,
                enforce_timer: config.enforce_timer,
                minimum_time_per_choice: config.minimum_time_per_choice,
                best_of: config.best_of,

                waiting_room: null,
            }
            this.queues.push(queue)
        }
    }

    updateServerConfig(server_config) {
        this.decks = server_config["decks"]

        // If the queue ids are unchanged, the queues themselves are still valid,
        // so update their settings in place and keep any waiting rooms alive.
        const old_ids = this.queue_config.map(config => config.id)
        const new_ids = server_config["queue_config"].map(config => config.id)
        if (JSON.stringify(old_ids) === JSON.stringify(new_ids)) {
            this.queue_config = server_config["queue_config"]
            for (const config of this.queue_config) {
                const queue = this.getQueueById(config["id"])
                if (!queue) {
                    continue
                }
                queue.name = config["name"]
                queue.season_restriction = config.season_restriction
                queue.custom_allowed = config.custom_allowed
                queue.banned = config.banned
                queue.starting_timer = config.starting_timer
                queue.enforce_timer = config.enforce_timer
                queue.minimum_time_per_choice = config.minimum_time_per_choice
                queue.best_of = config.best_of
            }
            return
        }

        // Queues are different, delete the old queues.
        for (const queue of this.queues) {
            if (queue.waiting_room) {
                for (const waiting_player of [...queue.waiting_room.players]) {
                    waiting_player.queue_id = null
                    waiting_player.send({
                        type: 'room_join_failed',
                        reason: 'queue_updated',
                    })
                }
                this.room_manager.deleteRoom(queue.waiting_room.name)
            }
        }

        // Create new queues.
        this.queue_config = server_config["queue_config"]
        this.initQueues()
    }

    findDeckConfig(deck_id) {
        return this.decks.find(deck => deck && typeof deck === 'object' && deck.character === deck_id)
    }

    // Alternate skins are suffixed with _<n> (e.g. "nanase_2"). They share the
    // season and ban status of the base character.
    getBaseDeckId(deck_id) {
        const skin_match = /^(.+)_([1-9]\d*)$/.exec(deck_id)
        if (!skin_match) {
            return deck_id
        }

        const base_deck_id = skin_match[1]
        if (this.findDeckConfig(base_deck_id)) {
            return base_deck_id
        }

        return deck_id
    }

    validateDeck(queue_id, deck_id) {
        // If the player picks random, their deck_id is random_*#deck_id
        // Where * is either s1, s2, etc. or just plain random#deck_id if all season random.
        // Just remove the # and everything before it if it is there.
        if (deck_id.startsWith("random")) {
            deck_id = deck_id.split("#")[1]
        }
        const queue = this.getQueueById(queue_id)
        if (!queue) {
            console.log(`Couldn't find queue ${queue_id}`)
            return false
        }

        if (queue.custom_allowed && deck_id.startsWith("custom")) {
            return true
        }

        const base_deck_id = this.getBaseDeckId(deck_id)
        const deck = this.findDeckConfig(base_deck_id)
        if (!deck) {
            console.log(`Couldn't find deck ${deck_id}`)
            return false
        }

        if (deck.season < queue.season_restriction.min || deck.season > queue.season_restriction.max) {
            return false
        }

        if (queue.banned.includes(deck_id) || queue.banned.includes(base_deck_id)) {
            return false
        }

        return true
    }

    validateCustomDeck(deck_definition) {
        if (!deck_definition) {
            return false
        }

        return true
    }

    // The character the lone queued player picked, so the lobby can show it.
    getVisibleWaitingDeckId(queue) {
        if (!queue.waiting_room || queue.waiting_room.players.length !== 1) {
            return ""
        }

        const waiting_player = queue.waiting_room.players[0]
        if (!waiting_player || typeof waiting_player.deck_id !== 'string') {
            return ""
        }

        if (waiting_player.deck_id.startsWith('random') && waiting_player.deck_id.includes('#')) {
            return waiting_player.deck_id.split('#')[1] || waiting_player.deck_id
        }

        return waiting_player.deck_id
    }

    getQueueInfos() {
        // Each queue has id, name, and match_available fields.
        return this.queues.map(queue => {
            const queue_info = {
                id: queue.id,
                name: queue.name,
                match_available: queue.waiting_room !== null
            }

            const waiting_deck_id = this.getVisibleWaitingDeckId(queue)
            if (queue_info.match_available && waiting_deck_id) {
                queue_info.waiting_deck_id = waiting_deck_id
            }

            return queue_info
        })
    }

    // Clears waiting rooms whose queued player is no longer reachable, so the
    // lobby never advertises a match that cannot be joined.
    pruneStaleQueues(is_player_alive) {
        for (const queue of this.queues) {
            if (!queue.waiting_room) {
                continue
            }
            if (!queue.waiting_room.players.some(player => is_player_alive(player))) {
                for (const player of queue.waiting_room.players) {
                    player.queue_id = null
                }
                this.room_manager.deleteRoom(queue.waiting_room.name)
                queue.waiting_room = null
            }
        }
    }

    addPlayer(queue_id, player, player_join_version) {
        const queue = this.getQueueById(queue_id)
        if (!queue) {
            console.log(`Couldn't find queue ${queue_id}`)
            return false
        }

        // A player who is already waiting in this queue (e.g. after a session
        // restore while their previous socket was still open) must never be
        // matched against themselves.
        if (queue.waiting_room && queue.waiting_room.is_player(player)) {
            player.queue_id = queue_id
            player.send({ type: 'room_waiting_for_opponent' })
            return true
        }

        // Never allow a player currently seated in an active game to join a
        // matchmaking queue without leaving their match first.
        if (player.room && player.room.is_player(player) && player.room.gameStarted && !player.room.is_game_over) {
            return false
        }

        // Leave any prior queue or non-live room (unstarted, finished, or
        // observed) before joining a new queue so the player cannot hold two
        // room memberships at once.
        this.leaveRoom(player)
        if (player.room) {
            this.room_manager.leaveRoom(player, false)
        }

        var success = false
        player.queue_id = queue_id
        if (queue.waiting_room) {
            // A room already exists for this match.
            if (queue.waiting_room.version < player_join_version) {
                // The player joining has a larger version,
                // kick the player in the room and make a new one.
                var player_in_room = queue.waiting_room.players[0]
                send_join_version_error(player_in_room)
                player_in_room.queue_id = null
                this.room_manager.leaveRoom(player_in_room, false)
                queue.waiting_room = this.createNewMatchRoom(queue, player_join_version, player)
                success = true
            } else if (queue.waiting_room.version > player_join_version) {
                // Lower version than room, probably need to update.
                // Send error message.
                send_join_version_error(player)
                player.queue_id = null
                return true
            } else {
                // Join the room successfully.
                success = queue.waiting_room.join(player)
                if (success) {
                    // QueueManager is no longer managing this room.
                    queue.waiting_room = null
                }
            }
        } else {
            // No room exists, create a new one for this match.
            queue.waiting_room = this.createNewMatchRoom(queue, player_join_version, player)
            success = true
        }
        return success
    }

    findQueueWithRoom(room_name) {
        for (const queue of this.queues) {
            if (queue.waiting_room) {
                if (queue.waiting_room.name === room_name) {
                    return queue
                }
            }
        }
        return null
    }

    leaveRoom(player) {
        // Find if this player was queued in any of the queue waiting rooms.
        // If so, remove that waiting room.
        for (const queue of this.queues) {
            if (queue.waiting_room) {
                if (queue.waiting_room.is_player(player)) {
                    this.room_manager.deleteRoom(queue.waiting_room.name)
                    queue.waiting_room = null
                }
            }
        }
        player.queue_id = null
    }

    createNewMatchRoom(queue, version, player) {
        const room_name = "Match_" + this.getNextMatchId()
        const new_room = this.room_manager.addRoom(
            version,
            room_name,
            this.database,
            queue.starting_timer,
            queue.enforce_timer,
            queue.minimum_time_per_choice
        )
        new_room.join(player)
        this.discord_connection.sendMatchmakingNotification(player.name, queue.name)
        return new_room
    }

    getQueueById(id) {
        return this.queues.find(queue => queue.id === id)
    }

    getNextMatchId() {
        var value = this.running_match_id++
        if (this.running_match_id > 999) {
            this.running_match_id = 1
        }
        return value
    }
}

function send_join_version_error(player) {
    const message = {
        type: 'room_join_failed',
        reason: 'version_mismatch'
    }
    player.send(message)
}
