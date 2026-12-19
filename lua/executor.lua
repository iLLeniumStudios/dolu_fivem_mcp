local resource = GetCurrentResourceName()
local prefix = resource .. ':mcp:lua:'
local active = {}
local MAX_LOGS = 100
local MAX_RESULT = 131072
local INSTRUCTION_BUDGET = 10000000

local function sanitize(value, depth, seen, budget)
    budget = budget or { remaining = 1000 }
    budget.remaining = budget.remaining - 1
    if budget.remaining < 0 then return { ['$type'] = 'max-items' } end
    local kind = type(value)
    if kind == 'nil' then return { ['$type'] = 'nil' } end
    if kind == 'string' then return #value > 8192 and value:sub(1, 8192) .. '[truncated]' or value end
    if kind == 'boolean' then return value end
    if kind == 'number' then
        if value ~= value or value == math.huge or value == -math.huge then
            return { ['$type'] = 'number', value = tostring(value) }
        end
        return value
    end
    if kind == 'vector2' or kind == 'vector3' or kind == 'vector4' or kind == 'quat' then
        local vector = { ['$type'] = kind, x = value.x, y = value.y }
        if kind ~= 'vector2' then vector.z = value.z end
        if kind == 'vector4' or kind == 'quat' then vector.w = value.w end
        return vector
    end
    if kind ~= 'table' then return { ['$type'] = kind } end
    if seen[value] then return { ['$type'] = 'circular' } end
    if depth >= 6 then return { ['$type'] = 'max-depth' } end
    seen[value] = true
    -- A table whose keys are exactly 1..n is a sequence; json.encode emits it as an array.
    local length = rawlen(value)
    if length > 0 then
        local count, sequence = 0, true
        for key in next, value do
            count = count + 1
            if math.type(key) ~= 'integer' or key < 1 or key > length then
                sequence = false
                break
            end
        end
        if sequence and count == length then
            local list = {}
            for i = 1, math.min(length, 100) do
                list[i] = sanitize(rawget(value, i), depth + 1, seen, budget)
            end
            if length > 100 then list[101] = { ['$type'] = 'truncated', omitted = length - 100 } end
            seen[value] = nil
            return list
        end
    end
    local result, entries, count, stringKeys = {}, {}, 0, true
    for key, item in next, value do
        count = count + 1
        if count > 100 then
            result['$truncated'] = true
            break
        end
        local safe = sanitize(item, depth + 1, seen, budget)
        if type(key) == 'string' then
            result[key:sub(1, 256)] = safe
        else
            stringKeys = false
        end
        entries[#entries + 1] = { key = sanitize(key, depth + 1, seen, budget), value = safe }
    end
    seen[value] = nil
    if stringKeys then return result end
    return { ['$type'] = 'table', entries = entries, truncated = count > 100 }
end

-- Case-insensitive Levenshtein distance; returns limit + 1 once it is exceeded.
local function distance(a, b, limit)
    if math.abs(#a - #b) > limit then return limit + 1 end
    local previous = {}
    for j = 0, #b do previous[j] = j end
    for i = 1, #a do
        local current, best, byte = { [0] = i }, i, a:byte(i)
        for j = 1, #b do
            local cost = byte == b:byte(j) and 0 or 1
            local found = math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost)
            current[j] = found
            if found < best then best = found end
        end
        if best > limit then return limit + 1 end
        previous = current
    end
    return previous[#b]
end

-- Suggests close global function names for "attempt to call a nil value (global/field/method 'X')".
local function didYouMean(message)
    local name = message:match("attempt to call a nil value %(%a+ '([%w_]+)'%)")
    if not name then return '' end
    local target = name:lower()
    local limit = math.max(1, math.min(4, #target // 3))
    local matches = {}
    for key, item in next, _G do
        if type(key) == 'string' and type(item) == 'function' and key ~= name and math.abs(#key - #name) <= 4 then
            local lower = key:lower()
            local found = distance(target, lower, limit)
            if found <= limit then
                local shared = 0
                while shared < #lower and lower:byte(shared + 1) == target:byte(shared + 1) do shared = shared + 1 end
                matches[#matches + 1] = { name = key, distance = found, prefix = shared }
            end
        end
    end
    if #matches == 0 then return '' end
    table.sort(matches, function(a, b)
        if a.distance ~= b.distance then return a.distance < b.distance end
        if a.prefix ~= b.prefix then return a.prefix > b.prefix end
        return a.name < b.name
    end)
    local names = {}
    for i = 1, math.min(3, #matches) do names[i] = matches[i].name end
    return '\nDid you mean: ' .. table.concat(names, ', ') .. '?'
end

local function listBytes(parts, count)
    local size = 2 + math.max(0, count - 1)
    for i = 1, count do size = size + #parts[i] end
    return size
end

-- Encodes within MAX_RESULT bytes, preserving ok/error: drops logs that do not fit
-- (counted in droppedLogs), then replaces the largest values with truncation markers.
local function encodeResult(meta, values, logs)
    local valueJson, logJson = {}, {}
    for i = 1, #values do valueJson[i] = json.encode(values[i]) end
    for i = 1, #logs do logJson[i] = json.encode(logs[i]) end
    -- Encoded meta without its closing brace, plus ',"values":', ',"logs":' and '}'.
    local function base() return #json.encode(meta) + 18 end
    local function assemble(kept)
        return json.encode(meta):sub(1, -2) .. ',"values":[' .. table.concat(valueJson, ',')
            .. '],"logs":[' .. table.concat(logJson, ',', 1, kept) .. ']}'
    end
    local valueBytes = listBytes(valueJson, #valueJson)
    if base() + valueBytes + listBytes(logJson, #logJson) <= MAX_RESULT then return assemble(#logJson) end
    meta.droppedLogs = #logJson -- reserve the widest value while sizing
    if base() + valueBytes + 2 > MAX_RESULT then
        meta.truncated = true
        local order = {}
        for i = 1, #valueJson do order[i] = i end
        table.sort(order, function(a, b) return #valueJson[a] > #valueJson[b] end)
        for _, index in ipairs(order) do
            if base() + valueBytes + 2 <= MAX_RESULT then break end
            local placeholder = json.encode({ ['$type'] = 'truncated', bytes = #valueJson[index] })
            valueBytes = valueBytes - #valueJson[index] + #placeholder
            valueJson[index] = placeholder
        end
        if base() + valueBytes + 2 > MAX_RESULT then return nil end
    end
    local available, used, kept = MAX_RESULT - base() - valueBytes, 2, 0
    for i = 1, #logJson do
        local added = #logJson[i] + (i > 1 and 1 or 0)
        if used + added > available then break end
        used, kept = used + added, i
    end
    meta.droppedLogs = kept < #logJson and #logJson - kept or nil
    return assemble(kept)
end

local function failure(id, message)
    TriggerEvent(prefix .. 'result', id, json.encode({
        ok = false, error = tostring(message):sub(1, 8192), durationMs = 0
    }):sub(1, -2) .. ',"values":[],"logs":[]}')
end

-- Local events: any resource could TriggerEvent them, so only accept this resource.
local function foreignInvoker(event)
    local invoker = GetInvokingResource()
    if invoker == nil or invoker == resource then return false end
    print(('[dolu_fivem_mcp] Rejected Lua %s from resource %s'):format(event, tostring(invoker)))
    return true
end

AddEventHandler(prefix .. 'execute', function(raw)
    if foreignInvoker('execute') then return end
    if type(raw) ~= 'string' or #raw > 270000 then
        print('[dolu_fivem_mcp] Rejected invalid Lua execution envelope')
        return
    end
    local decoded, request = pcall(json.decode, raw)
    if not decoded or type(request) ~= 'table' or type(request.id) ~= 'string'
        or type(request.code) ~= 'string' or #request.code > 65536
        or type(request.timeoutMs) ~= 'number' or request.timeoutMs < 100 or request.timeoutMs > 60000 then
        print('[dolu_fivem_mcp] Rejected malformed Lua execution request')
        return
    end
    if active[request.id] then
        failure(request.id, 'Duplicate execution id')
        return
    end
    local state = { alive = true }
    active[request.id] = state
    CreateThread(function()
        local start = GetGameTimer()
        local logs, cleanups = {}, {}
        local function log(...)
            if not state.alive or #logs >= MAX_LOGS then return end
            local values = table.pack(...)
            local parts = {}
            for i = 1, values.n do
                parts[i] = type(values[i]) == 'string' and values[i] or json.encode(sanitize(values[i], 0, {}))
            end
            local message = table.concat(parts, ' '):sub(1, 4096)
            logs[#logs + 1] = { level = 'info', message = message }
            TriggerEvent(prefix .. 'log', json.encode({
                id = request.id, seq = #logs, log = logs[#logs]
            }))
            print(('[%s][%s] %s'):format(resource, request.id, message))
        end
        local ctx = {
            id = request.id,
            resource = resource,
            alive = function() return state.alive and GetGameTimer() - start < request.timeoutMs end,
            log = log,
            sleep = function(ms)
                assert(type(ms) == 'number' and ms >= 0 and ms <= 60000, 'sleep expects 0..60000 milliseconds')
                assert(state.alive, 'Execution cancelled')
                Wait(ms)
                assert(state.alive and GetGameTimer() - start < request.timeoutMs, 'Execution cancelled or deadline exceeded')
            end,
            onCleanup = function(callback)
                assert(state.alive, 'Execution is no longer active')
                assert(type(callback) == 'function' and #cleanups < 100, 'Invalid or excessive cleanup callback')
                cleanups[#cleanups + 1] = callback
            end
        }
        local env = setmetatable({ ctx = ctx, print = log }, { __index = _G })
        local chunk, compileError = load(request.code, '@' .. resource .. '/mcp/' .. request.id .. '.lua', 't', env)
        if not chunk then
            active[request.id] = nil
            state.alive = false
            failure(request.id, compileError)
            return
        end
        -- Best-effort guard, not a sandbox: trusted code can bypass hooks or block in a native.
        -- The budget only covers work between frames: the game timer freezes while a thread
        -- hogs the frame and advances once it yields (Wait, ctx.sleep, exports).
        local guarded = type(debug) == 'table' and type(debug.sethook) == 'function'
        local instructions, tick = 0, start
        if guarded then
            debug.sethook(function()
                local now = GetGameTimer()
                if now ~= tick then
                    tick, instructions = now, 0
                end
                instructions = instructions + 10000
                if instructions >= INSTRUCTION_BUDGET then
                    error('Lua instruction budget exceeded (10M instructions without yielding; call Wait(0) or ctx.sleep in long loops)', 0)
                end
                if not ctx.alive() then error('Execution cancelled or deadline exceeded', 0) end
            end, '', 10000)
        end
        local failureMessage
        local returned = table.pack(xpcall(function() return chunk(ctx) end, function(err)
            failureMessage = tostring(err)
            return debug and debug.traceback and debug.traceback(failureMessage, 2) or failureMessage
        end))
        if guarded then debug.sethook() end
        state.alive = false
        active[request.id] = nil
        local ok = returned[1]
        local err
        if not ok then
            err = tostring(returned[2])
            local hint = failureMessage and didYouMean(failureMessage) or ''
            if hint ~= '' and err:sub(1, #failureMessage) == failureMessage then
                err = failureMessage .. hint .. err:sub(#failureMessage + 1)
            end
        end
        for i = #cleanups, 1, -1 do
            local cleaned, cleanupError = pcall(cleanups[i])
            if not cleaned then
                ok = false
                err = (err or '') .. '\nCleanup failed: ' .. tostring(cleanupError)
            end
        end
        local encoded, result = pcall(function()
            local values = {}
            if returned[1] then
                for i = 2, math.min(returned.n, 101) do
                    values[#values + 1] = sanitize(returned[i], 0, {})
                end
            end
            return encodeResult({
                ok = ok, error = err and err:sub(1, 8192),
                durationMs = math.max(0, GetGameTimer() - start),
                truncated = returned.n > 101 or nil
            }, values, logs)
        end)
        if not encoded then
            failure(request.id, 'Result serialization failed: ' .. tostring(result))
        elseif not result then
            failure(request.id, 'Result exceeds transport size limit; return a smaller value')
        else
            TriggerEvent(prefix .. 'result', request.id, result)
        end
    end)
end)

AddEventHandler(prefix .. 'cancel', function(id)
    if foreignInvoker('cancel') then return end
    if active[id] then active[id].alive = false end
end)

local function stopping(name)
    if name ~= resource then return end
    for _, state in pairs(active) do state.alive = false end
end
AddEventHandler('onResourceStop', stopping)
AddEventHandler('onClientResourceStop', stopping)
