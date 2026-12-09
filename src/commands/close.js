const { SlashCommandBuilder, PermissionFlagsBits } = require('discord.js');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('close')
        .setDescription('Closes the ticket and deletes the channel')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages),

    async execute(interaction) {
        if (!interaction.member.roles.cache.has(process.env.INCUBATOR_ROLE_ID) && 
            !interaction.member.roles.cache.has(process.env.SMALL_INC_ROLE_ID)) {
        return interaction.reply({ 
            content: "No have permission to close tickets.", 
            ephemeral: true 
        });
    }
        const userId = interaction.channel.topic?.split('UserID:')[1];
        if (!userId) return interaction.reply({ content: "Not a ticket channel.", ephemeral: true });

        if (interaction.client.modmail.locks.has(userId)) {
            return interaction.reply({ content: "Already closing", ephemeral: true});
        }
        
        await interaction.deferReply();
        interaction.client.modmail.closeTicket(interaction.channel, userId, interaction.user.tag);

        await interaction.editReply({
            content: "Ticket closing in 5 seconds...",
            files: ['./assets/reze_bye.gif']
        });
    }
};
