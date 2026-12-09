const { SlashCommandBuilder, Routes } = require('discord.js');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('ping')
        .setDescription('Check the bot\'s health and REST API latency'),
    async execute(interaction) {
        await interaction.deferReply();

        const start = process.hrtime.bigint();

        let restLatencyMs;
        try {
            await interaction.client.rest.get(Routes.user());
            restLatencyMs = Number(process.hrtime.bigint() - start) / 1e6;
        } catch (error) {
            return interaction.editReply(
                `Pong... but the REST API ping failed: ${error.message}`
            );
        }

        const wsLatencyMs = Math.max(0, Math.round(interaction.client.ws.ping));

        return interaction.editReply(
            `Pong! REST latency: **${Math.round(restLatencyMs)}ms** | Gateway heartbeat: **${wsLatencyMs}ms**`
        );
    }
};
